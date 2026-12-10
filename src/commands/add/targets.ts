import type { Diagnostic } from 'nostics';
import { p } from '../../ui/prompts.ts';
import { pc } from '../../ui/color.ts';
import { searchMultiselect } from '../../ui/search-multiselect.ts';
import { diagnostics, formatError } from '../../diagnostics.ts';
import { getAgentBaseDir, type InstallMode } from '../../agents/installer.ts';
import {
  DEFAULT_SELECTED_AGENTS,
  agents,
  detectInstalledAgents,
  getSubagentAgents,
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
 * A concrete install destination. For subagent-capable agents, `subagent`
 * optionally targets a subagent's project-scoped skills directory; when
 * omitted the skill installs to the root agent's directory.
 */
export interface InstallTarget {
  agent: AgentType;
  subagent?: string;
}

export interface TargetAgentSelection {
  agents: AgentType[];
  scope?: boolean;
  explicit: boolean;
  automatic?: 'all' | 'detected';
}

export interface AgentChoice {
  value: AgentType;
  label: string;
  hint?: string;
}

type CancelHandler = () => Promise<void>;

const AGENT_SELECT_MESSAGE = 'Which agents do you want to install to?';

const SCOPE_OPTIONS: Array<[boolean, string, string]> = [
  [false, 'Project', 'Install in current directory (committed with your project)'],
  [true, 'Global', 'Install in home directory (available across all projects)'],
];

const INSTALL_MODE_OPTIONS: Array<[InstallMode, string, string]> = [
  ['symlink', 'Symlink (Recommended)', 'Single source of truth, easy updates'],
  ['copy', 'Copy to all agents', 'Independent copies for each agent'],
];

const agentDisplayName = (agent: AgentType): string => agents[agent].displayName;
const toAgentChoice = (agent: AgentType): AgentChoice => ({
  value: agent,
  label: agentDisplayName(agent),
});
const hasGlobalSkillsDir = (agent: AgentType): boolean =>
  agents[agent].globalSkillsDir !== undefined;

async function ignoreFailure<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch {
    return undefined;
  }
}

async function cancelWith(onCancel?: CancelHandler): Promise<never> {
  await onCancel?.();
  exitInstallationCancelled();
}

async function selectAgentsWithHistory(
  message: string,
  items: AgentChoice[],
  fallbackSelected: AgentType[],
  extraOptions?: {
    required?: boolean;
    lockedSection?: { title: string; items: AgentChoice[]; hiddenCount: number };
    fallbackWhenHistoryEmpty?: boolean;
  }
): Promise<AgentType[] | symbol> {
  const { fallbackWhenHistoryEmpty = true, ...promptOptions } = extraOptions ?? {};
  const validValues = items.map((choice) => choice.value);
  const lastSelected = await ignoreFailure(getLastSelectedAgents);
  const validHistory = lastSelected?.filter((agent) => validValues.includes(agent as AgentType));
  const initialSelected =
    validHistory && (!fallbackWhenHistoryEmpty || validHistory.length > 0)
      ? (validHistory as AgentType[])
      : fallbackSelected.filter((agent) => validValues.includes(agent));

  const selected = await searchMultiselect({
    message,
    items,
    initialSelected,
    ...promptOptions,
  });

  if (!isCancelled(selected)) {
    await ignoreFailure(() => saveSelectedAgents(selected as string[]));
  }
  return selected as AgentType[] | symbol;
}

/** Human-readable label for an install target, e.g. "Eve (research)". */
export const targetDisplayName = ({ agent, subagent }: InstallTarget): string =>
  subagent
    ? `${agentDisplayName(agent)} (${stripTerminalEscapes(subagent)})`
    : agentDisplayName(agent);

/** Stable key used to deduplicate / index per-target state. */
export const targetKey = ({ agent, subagent }: InstallTarget): string =>
  subagent ? `${agent}:${subagent}` : agent;

/**
 * Expand the selected agents into concrete install targets, fanning
 * subagent-capable agents out across the chosen subagents (root and/or named).
 */
export function buildInstallTargets(
  agentList: AgentType[],
  subagents: Array<string | undefined>
): InstallTarget[] {
  return agentList.flatMap((agent): InstallTarget[] =>
    agents[agent].subagents ? subagents.map((subagent) => ({ agent, subagent })) : [{ agent }]
  );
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
export function ensureUniversalAgents(agentList: AgentType[]): AgentType[] {
  const canonicalUniversalAgents = getUniversalAgents().filter(readsCanonicalGlobally);
  return [...new Set([...agentList, ...canonicalUniversalAgents])];
}

/**
 * Symlink from a canonical copy only when targets span several skills
 * directories; a single directory, or targets that each own their canonical
 * directory, gets a plain copy.
 */
export function defaultInstallMode(targets: InstallTarget[], global: boolean): InstallMode {
  const baseDirs = new Set(
    targets.map((target) => getAgentBaseDir(target.agent, global, undefined, target.subagent))
  );
  return baseDirs.size <= 1 || targets.every((target) => agents[target.agent].ownsCanonicalDir)
    ? 'copy'
    : 'symlink';
}

/**
 * Automatic candidates: the host agent plus universal agents, otherwise a
 * detected project-exclusive agent alone when preferred, every agent when none
 * is detected, or detected agents plus universal. Callers handle scope-specific
 * filtering and notices.
 */
export async function nonInteractiveTargetAgents(
  cwd = process.cwd(),
  { preferProjectExclusive = true } = {}
): Promise<AgentType[]> {
  const detectedHost = await detectAgent();
  const hostAgent = detectedHost.isAgent ? getAgentType(detectedHost.agent.name) : null;
  if (hostAgent) return ensureUniversalAgents([hostAgent]);

  const installed = await detectInstalledAgents(cwd);
  if (preferProjectExclusive) {
    const exclusive = installed.find((agent) => agents[agent].projectExclusive !== undefined);
    if (exclusive) return [exclusive];
  }
  return installed.length > 0
    ? ensureUniversalAgents(installed)
    : (Object.keys(agents) as AgentType[]);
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
 * Pre-selects the last used agents if available and saves the selection for future use.
 */
export function promptForAgents(
  message: string,
  items: AgentChoice[]
): Promise<AgentType[] | symbol> {
  const validValues = items.map((choice) => choice.value);
  const defaultAgents = DEFAULT_SELECTED_AGENTS.filter((agent) => validValues.includes(agent));
  return selectAgentsWithHistory(message, items, defaultAgents, { required: true });
}

/**
 * Agents picked automatically (detected, the agent we run inside, or every agent
 * with --yes) that have no global skills directory are skipped with one notice
 * on a global install, instead of failing once per skill. Explicit choices keep
 * that error, and so does a selection where no agent supports global installs.
 */
export function skipAgentsWithoutGlobalDir(
  agentList: AgentType[],
  options: { global: boolean; explicitlySelected?: ReadonlySet<AgentType> }
): AgentType[] {
  if (!options.global) return agentList;
  const shouldKeep = (agent: AgentType) =>
    hasGlobalSkillsDir(agent) || options.explicitlySelected?.has(agent);
  const skipped = agentList.filter((agent) => !shouldKeep(agent));
  if (skipped.length === 0 || !agentList.some(hasGlobalSkillsDir)) return agentList;
  p.log.info(`Skipping ${skipped.map(agentDisplayName).join(', ')}: no global skills directory`);
  return agentList.filter(shouldKeep);
}

export function validateRequestedAgents(
  requested: string[],
  agentsConfig?: AgentsConfig
): Diagnostic | null {
  const valid = Object.keys(agents);
  const invalid = requested.filter((agent) => !valid.includes(agent));
  if (invalid.length > 0) return diagnostics.SKILLS_INVALID_AGENTS({ invalid, valid });
  const disallowed = agentsConfig
    ? requested.filter((agent) => !isAgentAllowed(agent, agentsConfig))
    : [];
  return disallowed.length > 0
    ? diagnostics.SKILLS_AGENT_NOT_ALLOWED({ agents: disallowed })
    : null;
}

/**
 * Choose which subagent destinations (root = `undefined` and/or named subagents)
 * to install into for a subagent-capable agent. Global installs never prompt for
 * project-scoped subagents.
 */
async function selectSubagentTargets(
  agent: AgentType,
  {
    subagent,
    yes,
    global,
    onCancel,
  }: {
    subagent?: string[];
    yes?: boolean;
    global: boolean;
    onCancel?: CancelHandler;
  }
): Promise<Array<string | undefined>> {
  if (subagent?.length) {
    // Non-interactive: 'root' or '.' selects the root agent.
    return [...new Set(subagent.map((s) => (s === 'root' || s === '.' ? undefined : s)))];
  }
  const config = agents[agent];
  if (global || yes || !config.subagents) return [undefined];
  const availableSubagents = config.subagents.discover(process.cwd());
  if (availableSubagents.length === 0) return [undefined];

  const selected = await p.multiselect<string>({
    message: config.subagents.promptMessage,
    options: [
      { value: '', label: 'Root agent', hint: config.skillsDir },
      ...availableSubagents.map((name) => {
        const safe = stripTerminalEscapes(name);
        return { value: name, label: safe, hint: config.subagents!.formatHint(safe) };
      }),
    ],
    initialValues: [''],
    required: true,
  });
  if (isCancelled(selected)) return cancelWith(onCancel);
  return selected.map((s) => (s === '' ? undefined : s));
}

/** Resolve the install scope, filter automatic targets, and expand subagents. */
export async function finalizeTargetAgents(
  chosen: TargetAgentSelection,
  options: {
    yes?: boolean;
    subagent?: string[];
    explicitlySelected: ReadonlySet<AgentType>;
    onCancel?: CancelHandler;
  }
): Promise<{
  targetAgents: AgentType[];
  installTargets: InstallTarget[];
  installGlobally: boolean;
}> {
  const subagentAgents = getSubagentAgents();
  const missingSubagentAgents = options.subagent?.length
    ? subagentAgents.filter((agent) => !chosen.agents.includes(agent))
    : [];
  const agentsWithSubagent =
    missingSubagentAgents.length > 0 ? [...chosen.agents, ...missingSubagentAgents] : chosen.agents;
  let { scope } = chosen;
  if (scope === undefined && !options.yes && agentsWithSubagent.some(hasGlobalSkillsDir)) {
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
      `Installing to: ${targetAgents.map((agent) => pc.cyan(agentDisplayName(agent))).join(', ')}`
    );
  }
  const subagentOwner = targetAgents.find((agent) => agents[agent].subagents !== undefined);
  const subagentTargets = subagentOwner
    ? await selectSubagentTargets(subagentOwner, { ...options, global: installGlobally })
    : [undefined];
  return {
    targetAgents,
    installTargets: buildInstallTargets(targetAgents, subagentTargets),
    installGlobally,
  };
}

type SelectPromptOptions<T> = Parameters<typeof p.select<T>>[0]['options'];

async function selectPromptOption<T>(
  message: string,
  choices: Array<[T, string, string]>,
  onCancel?: CancelHandler
): Promise<T> {
  const options = choices.map(([value, label, hint]) => ({
    value,
    label,
    hint,
  })) as SelectPromptOptions<T>;
  const selected = await p.select<T>({ message, options });
  return p.isCancel(selected) ? cancelWith(onCancel) : selected;
}

/**
 * Asks whether to install globally (true) or into the project (false).
 * Runs onCancel before exiting when the user cancels.
 */
export const promptForInstallScope = (onCancel?: CancelHandler): Promise<boolean> =>
  selectPromptOption('Installation scope', SCOPE_OPTIONS, onCancel);

/** Asks whether to symlink or copy. Runs onCancel before exiting when the user cancels. */
export const promptForInstallMode = (onCancel?: CancelHandler): Promise<InstallMode> =>
  selectPromptOption('Installation method', INSTALL_MODE_OPTIONS, onCancel);

export async function resolveInstallMode(
  targets: InstallTarget[],
  global: boolean,
  options: { copy?: boolean; symlink?: boolean; yes?: boolean; configMode?: string },
  onCancel?: CancelHandler
): Promise<{ mode: InstallMode; lockedMode: { installMode?: 'copy' } }> {
  const configuredMode =
    options.configMode === 'copy' || options.configMode === 'symlink'
      ? options.configMode
      : undefined;
  const explicitMode: InstallMode | undefined = options.copy
    ? 'copy'
    : options.symlink
      ? 'symlink'
      : configuredMode;
  const inferredMode = defaultInstallMode(targets, global);

  // Only prompt for install mode when neither CLI nor config already decided it.
  let mode: InstallMode = explicitMode ?? inferredMode;
  if (explicitMode === undefined && !options.yes && mode === 'symlink') {
    mode = await promptForInstallMode(onCancel);
  }

  // Recorded only when explicitly chosen or overriding symlink default: otherwise
  // `update` derives the same mode from its targets.
  const shouldLockCopyMode =
    mode === 'copy' && (explicitMode === 'copy' || inferredMode === 'symlink');
  return { mode, lockedMode: shouldLockCopyMode ? { installMode: 'copy' as const } : {} };
}

export async function confirmProceed(
  yes?: boolean,
  onCancel?: CancelHandler,
  initialValue?: boolean
): Promise<void> {
  if (yes) return;
  const confirmed = await p.confirm({
    message: 'Proceed with installation?',
    ...(initialValue !== undefined && { initialValue }),
  });
  if (p.isCancel(confirmed) || !confirmed) await cancelWith(onCancel);
}

export function promptWithUniversalLocked(
  selectableAgents: AgentType[],
  options: {
    global?: boolean;
    universalAgents: AgentType[];
    visibleUniversalAgents: AgentType[];
    fallbackSelected?: AgentType[];
    fallbackWhenHistoryEmpty?: boolean;
  }
): Promise<AgentType[] | symbol> {
  const items: AgentChoice[] = selectableAgents.map((agent) => ({
    ...toAgentChoice(agent),
    hint: options.global ? agents[agent].globalSkillsDir! : agents[agent].skillsDir,
  }));
  const hiddenCount = options.universalAgents.length - options.visibleUniversalAgents.length;
  const lockedSection = {
    title: 'Universal (.agents/skills)',
    items: options.visibleUniversalAgents.map(toAgentChoice),
    hiddenCount,
  };
  return selectAgentsWithHistory(AGENT_SELECT_MESSAGE, items, options.fallbackSelected ?? [], {
    lockedSection,
    fallbackWhenHistoryEmpty: options.fallbackWhenHistoryEmpty,
  });
}

/**
 * Interactive agent selection using fuzzy search.
 * Shows universal agents as locked (always selected), and other agents as selectable.
 * In global mode, universal agents that do not read ~/.agents/skills (e.g. Antigravity)
 * need their own global directory, so they are offered as selectable agents instead.
 * On first run (no prior history), pre-selects detected selectable agents.
 */
export function selectAgentsInteractive(options: {
  global?: boolean;
  installedAgents?: AgentType[];
  agentsConfig?: AgentsConfig;
}): Promise<AgentType[] | symbol> {
  const isAvailable = (agent: AgentType) =>
    (!options.agentsConfig || isAgentAllowed(agent, options.agentsConfig)) &&
    (!options.global || hasGlobalSkillsDir(agent));
  const isCoveredByCanonical = (agent: AgentType) =>
    options.global ? readsCanonicalGlobally(agent) : isUniversalAgent(agent);
  const isLocked = (agent: AgentType) => isAvailable(agent) && isCoveredByCanonical(agent);

  const otherAgents = (Object.keys(agents) as AgentType[]).filter(
    (agent) => !agents[agent].projectExclusive && isAvailable(agent) && !isCoveredByCanonical(agent)
  );
  const universalAgents = getUniversalAgents().filter(isLocked);
  const visibleUniversalAgents = getVisibleUniversalAgents().filter(isLocked);

  return promptWithUniversalLocked(otherAgents, {
    global: options.global,
    universalAgents,
    visibleUniversalAgents,
    fallbackSelected: options.installedAgents,
    fallbackWhenHistoryEmpty: false,
  });
}

export async function detectAgentsWithSpinner(spinner: Spinner): Promise<AgentType[]> {
  spinner.start('Loading agents…');
  const installed = await detectInstalledAgents();
  const totalAgents = Object.keys(agents).length;
  if (installed.length > 1) {
    spinner.stop(
      `Detected ${installed.length} of ${totalAgents} supported agents: ${installed.map(agentDisplayName).join(', ')}`
    );
  } else {
    spinner.clear();
  }
  return installed;
}

/**
 * Decide which agents to install to: `--agent`, else the detected agents, else
 * a prompt. `scope` is set when the user had to pick it before picking agents,
 * and `explicit` is true when the user chose the agents in a prompt.
 */
export async function chooseTargetAgents(
  options: {
    agent?: string[];
    yes?: boolean;
    global?: boolean;
    agentsConfig?: AgentsConfig;
  },
  spinner: Spinner,
  hooks: {
    /** Runs before exiting when the user cancels a prompt. */
    onCancel?: CancelHandler;
    /** Offer a detected project-exclusive agent as the only target. */
    projectExclusive?: {
      interactive: boolean;
      formatPromptMessage: (agent: AgentType) => string;
    };
  } = {}
): Promise<TargetAgentSelection> {
  const { onCancel, projectExclusive } = hooks;
  const { agentsConfig } = options;
  const filterAllowed = (list: AgentType[]) =>
    agentsConfig ? list.filter((agent) => isAgentAllowed(agent, agentsConfig)) : list;

  let scope = options.global;
  const allAllowedAgents = filterAllowed(Object.keys(agents) as AgentType[]);

  const makeSelection = (
    selectedAgents: AgentType[],
    explicit: boolean,
    automatic?: 'all' | 'detected'
  ): TargetAgentSelection => ({
    agents: selectedAgents,
    scope,
    explicit,
    ...(automatic && { automatic }),
  });

  const promptInteractive = async (installedAgents: AgentType[]): Promise<TargetAgentSelection> => {
    // Ask the scope first: a global prompt offers agents with their own global dir.
    scope ??= await promptForInstallScope(onCancel);
    const selected = await selectAgentsInteractive({
      global: scope,
      installedAgents,
      agentsConfig,
    });
    return isCancelled(selected) ? cancelWith(onCancel) : makeSelection(selected, true);
  };

  // --agent '*' selects all allowed agents
  if (options.agent?.includes('*')) return makeSelection(allAllowedAgents, false, 'all');
  // Named --agent values were already validated at the start of runAdd.
  if (options.agent?.length) return makeSelection(options.agent as AgentType[], false);

  const installed = filterAllowed(await detectAgentsWithSpinner(spinner));

  // Project-exclusive agents have no global preference, so a global install never prefers them.
  const exclusiveAgent =
    projectExclusive && !options.global
      ? installed.find((agent) => agents[agent].projectExclusive !== undefined)
      : undefined;
  if (exclusiveAgent && (options.yes || projectExclusive!.interactive)) {
    const exclusiveConfig = agents[exclusiveAgent].projectExclusive!;
    const installToExclusive = options.yes
      ? true
      : await p.confirm({
          message: projectExclusive!.formatPromptMessage(exclusiveAgent),
          initialValue: true,
        });
    if (p.isCancel(installToExclusive)) await cancelWith(onCancel);
    if (!installToExclusive) return promptInteractive(installed);
    p.log.info(`Installing to: ${pc.cyan(exclusiveConfig.targetLabel)}`);
    return makeSelection([exclusiveAgent], !options.yes);
  }

  if (installed.length === 0) {
    if (options.yes) return makeSelection(allAllowedAgents, false, 'all');
    p.log.info('Select agents to install skills to');
    const choices = allAllowedAgents
      .filter(
        (agent) =>
          (!projectExclusive || !agents[agent].projectExclusive) &&
          (!scope || hasGlobalSkillsDir(agent))
      )
      .map(toAgentChoice);
    const selected = await promptForAgents(AGENT_SELECT_MESSAGE, choices);
    return isCancelled(selected) ? cancelWith(onCancel) : makeSelection(selected, true);
  }

  // Auto-select detected agents + ensure universal agents are included
  if (installed.length === 1 || options.yes) {
    return makeSelection(filterAllowed(ensureUniversalAgents(installed)), false, 'detected');
  }

  return promptInteractive(installed);
}

import type { Diagnostic } from 'nostics';
import { p } from '../../ui/prompts.ts';
import { pc } from '../../ui/color.ts';
import { formatList } from '../../ui/format.ts';
import { searchMultiselect } from '../../ui/search-multiselect.ts';
import { diagnostics, formatError } from '../../diagnostics.ts';
import { getAgentBaseDir, type InstallMode } from '../../agents/installer.ts';
import {
  DEFAULT_SELECTED_AGENTS,
  agents,
  detectInstalledAgents,
  getAgentIds,
  getSubagentAgents,
  getUniversalAgents,
  getVisibleUniversalAgents,
  isUniversalAgent,
  readsCanonicalGlobally,
  supportsGlobalInstall,
} from '../../agents/definitions.ts';
import { detectAgent, getAgentType } from '../../agents/detect.ts';
import {
  getLastSelectedAgents,
  getLastSelectedScope,
  saveSelectedAgents,
  saveSelectedScope,
} from '../../lock/global.ts';
import { stripTerminalEscapes } from '../../skills/sanitize.ts';
import { isAgentAllowed } from '../../api/config.ts';
import type { AgentsConfig } from '../../api/types.ts';
import type { AgentType, Spinner } from '../../types.ts';

export const isCancelled = (value: unknown): value is symbol => typeof value === 'symbol';

/** Concrete install destination (`subagent` omitted = root agent). */
export interface InstallTarget {
  agent: AgentType;
  subagent?: string;
}

export interface TargetAgentSelection {
  agents: AgentType[];
  scope?: boolean;
  explicit: boolean;
  /** Agents picked or detected independently of the locked universal targets. */
  directAgents?: AgentType[];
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
  [false, 'Project', 'Current directory · committed with your project'],
  [true, 'Global', 'Home directory · available across all projects'],
];

const INSTALL_MODE_OPTIONS: Array<[InstallMode, string, string]> = [
  ['symlink', 'Symlink (Recommended)', 'Single source of truth in .agents/skills, easy updates'],
  ['copy', 'Copy to all agents', 'Independent copies in each agent directory'],
];

const agentDisplayName = (agent: AgentType): string => agents[agent].displayName;
const toAgentChoice = (agent: AgentType): AgentChoice => ({
  value: agent,
  label: agentDisplayName(agent),
});
const hasGlobalSkillsDir = supportsGlobalInstall;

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

export const targetDisplayName = ({ agent, subagent }: InstallTarget): string =>
  subagent
    ? `${agentDisplayName(agent)} (${stripTerminalEscapes(subagent)})`
    : agentDisplayName(agent);

export const targetKey = ({ agent, subagent }: InstallTarget): string =>
  subagent ? `${agent}:${subagent}` : agent;

export function buildInstallTargets(
  agentList: AgentType[],
  subagents: Array<string | undefined>
): InstallTarget[] {
  return agentList.flatMap((agent): InstallTarget[] =>
    agents[agent].subagents ? subagents.map((subagent) => ({ agent, subagent })) : [{ agent }]
  );
}

/** Add universal agents sharing canonical global dir; omit agents with own global dir (e.g. Antigravity). */
export function ensureUniversalAgents(agentList: AgentType[]): AgentType[] {
  const canonicalUniversalAgents = getUniversalAgents().filter(readsCanonicalGlobally);
  return [...new Set([...agentList, ...canonicalUniversalAgents])];
}

/** Symlink only when targets span multiple distinct dirs; otherwise copy. */
export function defaultInstallMode(targets: InstallTarget[], global: boolean): InstallMode {
  const baseDirs = new Set(
    targets.map((target) => getAgentBaseDir(target.agent, global, undefined, target.subagent))
  );
  return baseDirs.size <= 1 || targets.every((target) => agents[target.agent].ownsCanonicalDir)
    ? 'copy'
    : 'symlink';
}

/** Auto-select agents: host+universal, project-exclusive, detected+universal, or all when none detected. */
export async function nonInteractiveTargetAgents(
  cwd = process.cwd(),
  {
    preferProjectExclusive = true,
    isAllowed = () => true,
  }: {
    preferProjectExclusive?: boolean;
    isAllowed?: (agent: AgentType) => boolean;
  } = {}
): Promise<AgentType[]> {
  const detectedHost = await detectAgent();
  const hostAgent = detectedHost.isAgent ? getAgentType(detectedHost.agent.name) : null;
  if (hostAgent) {
    const targets = ensureUniversalAgents([hostAgent]).filter(isAllowed);
    if (targets.length > 0) return targets;
  }

  const installed = await detectInstalledAgents(cwd);
  if (preferProjectExclusive) {
    const exclusive = installed.find((agent) => agents[agent].projectExclusive && isAllowed(agent));
    if (exclusive) return [exclusive];
  }
  const detected = installed.length > 0 ? ensureUniversalAgents(installed).filter(isAllowed) : [];
  return detected.length > 0 ? detected : getAgentIds().filter(isAllowed);
}

/** Exit 0 on interactive cancel; exit 1 in non-TTY where stdin EOF cancelled the prompt. */
export function exitInstallationCancelled(): never {
  p.cancel('Installation cancelled');
  if (!process.stdin.isTTY) {
    console.error(formatError(diagnostics.SKILLS_PROMPT_REQUIRES_TTY()));
    process.exit(1);
  }
  process.exit(0);
}

export function promptForAgents(
  message: string,
  items: AgentChoice[]
): Promise<AgentType[] | symbol> {
  const validValues = items.map((choice) => choice.value);
  const defaultAgents = DEFAULT_SELECTED_AGENTS.filter((agent) => validValues.includes(agent));
  return selectAgentsWithHistory(message, items, defaultAgents, { required: true });
}

/** Skip auto-selected project-only agents on global install (keep errors for explicit choices). */
export function skipAgentsWithoutGlobalDir(
  agentList: AgentType[],
  options: { global: boolean; explicitlySelected?: ReadonlySet<AgentType> }
): AgentType[] {
  if (!options.global) return agentList;
  const shouldKeep = (agent: AgentType) =>
    hasGlobalSkillsDir(agent) || options.explicitlySelected?.has(agent);
  const skipped = agentList.filter((agent) => !shouldKeep(agent));
  if (skipped.length === 0 || !agentList.some(hasGlobalSkillsDir)) return agentList;
  p.log.info(`Skipping ${formatList(skipped.map(agentDisplayName))}: no global skills directory`);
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
  hintAgents: AgentType[];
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
    const visibleUniversal = new Set(getVisibleUniversalAgents());
    const prioritized = [...targetAgents].sort((a, b) => {
      const rank = (agent: AgentType) =>
        !isUniversalAgent(agent) ? 0 : visibleUniversal.has(agent) ? 1 : 2;
      return rank(a) - rank(b);
    });
    const display = formatList(
      prioritized.map((agent) => pc.cyan(agentDisplayName(agent))),
      5
    );
    p.log.info(`Installing to: ${display}`);
  }
  const subagentOwner = targetAgents.find((agent) => agents[agent].subagents !== undefined);
  const subagentTargets = subagentOwner
    ? await selectSubagentTargets(subagentOwner, { ...options, global: installGlobally })
    : [undefined];
  // Wildcards and host expansion bypass installed-agent discovery. Check only targets
  // with a project hint, without treating them as explicitly selected for installation.
  const hintAgents: AgentType[] = [];
  if (!installGlobally) {
    for (const agent of targetAgents) {
      const config = agents[agent];
      if (!config.projectInstallHint) continue;
      if (
        options.explicitlySelected.has(agent) ||
        (chosen.directAgents?.includes(agent) ?? (await config.detectInstalled()))
      ) {
        hintAgents.push(agent);
      }
    }
  }

  return {
    hintAgents,
    targetAgents,
    installTargets: buildInstallTargets(targetAgents, subagentTargets),
    installGlobally,
  };
}

type SelectPromptOptions<T> = Parameters<typeof p.select<T>>[0]['options'];

async function selectPromptOption<T>(
  message: string,
  choices: Array<[T, string, string]>,
  onCancel?: CancelHandler,
  initialValue?: T
): Promise<T> {
  const options = choices.map(([value, label, hint]) => ({
    value,
    label,
    hint,
  })) as SelectPromptOptions<T>;
  const selected = await p.select<T>({
    message,
    options,
    ...(initialValue !== undefined && { initialValue }),
  });
  return p.isCancel(selected) ? cancelWith(onCancel) : selected;
}

export async function promptForInstallScope(onCancel?: CancelHandler): Promise<boolean> {
  const remembered = await ignoreFailure(getLastSelectedScope);
  const scope = await selectPromptOption(
    'Installation scope',
    SCOPE_OPTIONS,
    onCancel,
    remembered === undefined ? undefined : remembered === 'global'
  );
  await ignoreFailure(() => saveSelectedScope(scope ? 'global' : 'project'));
  return scope;
}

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

  let mode: InstallMode = explicitMode ?? inferredMode;
  if (explicitMode === undefined && !options.yes && mode === 'symlink') {
    mode = await promptForInstallMode(onCancel);
  }

  // Lock copy mode only when chosen or overriding symlink default.
  const shouldLockCopyMode =
    mode === 'copy' && (explicitMode === 'copy' || inferredMode === 'symlink');
  return { mode, lockedMode: shouldLockCopyMode ? { installMode: 'copy' as const } : {} };
}

export async function confirmProceed(
  yes?: boolean,
  onCancel?: CancelHandler,
  initialValue?: boolean,
  message = 'Proceed with installation?'
): Promise<void> {
  if (yes) return;
  const confirmed = await p.confirm({
    message,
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

/** Interactive agent picker: locks canonical universal agents; offers non-canonical global agents as selectable. */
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

  const installedSet = new Set(options.installedAgents ?? []);
  const otherAgents = (Object.keys(agents) as AgentType[])
    .filter(
      (agent) =>
        !agents[agent].projectExclusive && isAvailable(agent) && !isCoveredByCanonical(agent)
    )
    .sort((a, b) => Number(installedSet.has(b)) - Number(installedSet.has(a)));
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
  if (installed.length > 1) {
    spinner.stop(
      `Detected ${installed.length} agents: ${formatList(installed.map(agentDisplayName))}`
    );
  } else {
    spinner.clear();
  }
  return installed;
}

export async function chooseTargetAgents(
  options: {
    agent?: string[];
    yes?: boolean;
    global?: boolean;
    agentsConfig?: AgentsConfig;
  },
  spinner: Spinner,
  hooks: {
    onCancel?: CancelHandler;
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
    scope ??= await promptForInstallScope(onCancel);
    const selected = await selectAgentsInteractive({
      global: scope,
      installedAgents,
      agentsConfig,
    });
    if (isCancelled(selected)) return cancelWith(onCancel);
    return { ...makeSelection(selected, true), directAgents: installedAgents };
  };

  if (options.agent?.includes('*')) return makeSelection(allAllowedAgents, false, 'all');
  if (options.agent?.length) return makeSelection(options.agent as AgentType[], false);

  const installed = filterAllowed(await detectAgentsWithSpinner(spinner));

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
    if (isCancelled(selected)) return cancelWith(onCancel);
    return { ...makeSelection(selected, true), directAgents: selected };
  }

  if (installed.length === 1 || options.yes) {
    return {
      ...makeSelection(filterAllowed(ensureUniversalAgents(installed)), false, 'detected'),
      directAgents: installed,
    };
  }

  return promptInteractive(installed);
}

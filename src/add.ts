import {
  p,
  isQuiet,
  withQuietOutput,
  logInfo,
  silentSpinner,
  errorOutro,
  confirmationNote,
  securityNote,
  diagnosticDetail,
} from './cli-prompts.ts';
import { pc } from './color.ts';
import { existsSync } from 'fs';
import { homedir } from 'os';
import { sep, join, dirname, relative, isAbsolute, basename } from 'path';
import {
  parseSource,
  getOwnerRepo,
  parseOwnerRepo,
  isRepoPrivate,
  lookupGitHubRepo,
  withCanonicalGitHubRepo,
} from './source-parser.ts';
import { stripTerminalEscapes } from './sanitize.ts';
import { searchMultiselect } from './prompts/search-multiselect.ts';
import type { Diagnostic } from 'nostics';
import { diagnostics, formatError, gitCloneDiagnostics } from './diagnostics.ts';
import { cloneRepo, cleanupTempDir, getHeadCommit } from './git.ts';
import {
  discoverSkills,
  getSkillDisplayName,
  filterSkills,
  filterSkillsForAdd,
  isSkillGlob,
  matchSkillGlob,
  shouldInstallInternalSkills,
} from './skills.ts';
import {
  installSkillForAgent,
  installBlobSkillForAgent,
  isSkillInstalled,
  getCanonicalPath,
  getInstallPath,
  findCategoryDirSkills,
  getAgentBaseDir,
  installWellKnownSkillForAgent,
  sanitizeName,
  setInstalledSkillName,
  shouldSkipProjectAgentDir,
  type InstallMode,
} from './installer.ts';
import {
  detectInstalledAgents,
  agents,
  getUniversalAgents,
  getVisibleUniversalAgents,
  isUniversalAgent,
  readsCanonicalGlobally,
  getEveSubagents,
} from './agents.ts';
import {
  track,
  setVersion,
  fetchAuditData,
  isEnabled as isTelemetryEnabled,
  type AuditResponse,
  type PartnerAudit,
  type SkillAuditData,
} from './telemetry.ts';
import { detectAgent, getAgentType } from './detect-agent.ts';
import {
  wellKnownProvider,
  computeWellKnownSkillDigest,
  type WellKnownSkill,
  type DiscoveredWellKnownSkill,
} from './providers/index.ts';
import { downloadSource } from './download-source.ts';
import { warn } from './warnings.ts';
import { mapConcurrent } from './concurrency.ts';
import {
  addSkillToLock,
  getSkillLockPath,
  getGitHubToken,
  isPromptDismissed,
  dismissPrompt,
  getLastSelectedAgents,
  saveSelectedAgents,
} from './skill-lock.ts';
import {
  addSkillToLocalLock,
  getLocalLockPath,
  readLocalLock,
  computeSkillFolderHash,
  frozenLockfileError,
  lockChangeReason,
  type LocalSkillLockEntry,
  type LocalSkillLockFile,
} from './local-lock.ts';
import {
  collectSkillFolderFiles,
  hashSkillFiles,
  isExcludedPath,
  type HashedFile,
} from './skill-hash.ts';
import { setFrontmatterName } from './frontmatter.ts';
import type { Skill, AgentType, ParsedSource } from './types.ts';
import {
  tryBlobInstall,
  type BlobFallback,
  BLOB_ALLOWED_REPOS,
  getSkillFolderHashFromTree,
  fetchRepoTree,
  type BlobSkill,
  type BlobInstallResult,
} from './blob.ts';
import { collectSkillsShFiles, computeSkillsShTreeHash } from './skills-sh-hash.ts';
import packageJson from '../package.json' with { type: 'json' };
import { parseCliArgs } from './cli-args.ts';
import { getUpdateNotice } from './update-notice.ts';
import {
  downloadNotionUrl,
  isNotionPackUrl,
  isNotionSource,
  parseNotionSkillUrl,
  prepareNotionPackSource,
  prepareNotionSkillSource,
} from './notion-test.ts';

// Helper to check if a value is a cancel symbol (works with both clack and our custom prompts)
const isCancelled = (value: unknown): value is symbol => typeof value === 'symbol';
const EVE_AGENT_LABEL = 'eve agent';

/**
 * Check if a source identifier (owner/repo format) represents a private GitHub repo.
 * Returns true if private, false if public, null if unable to determine or not a GitHub repo.
 */
async function isSourcePrivate(source: string): Promise<boolean | null> {
  const ownerRepo = parseOwnerRepo(source);
  if (!ownerRepo) {
    // Not in owner/repo format, assume not private (could be other providers)
    return false;
  }
  return isRepoPrivate(ownerRepo.owner, ownerRepo.repo);
}

export function getLockSource(parsedUrl: string, normalizedSource: string | null): string | null {
  // Preserve SSH URLs in lock files instead of normalizing to owner/repo shorthand.
  // When normalizedSource is used, parseSource() later resolves it to HTTPS,
  // breaking restore for private repos that require SSH authentication.
  const isSSH = parsedUrl.startsWith('git@') || parsedUrl.startsWith('ssh://');
  if (isSSH) {
    return parsedUrl;
  }
  if (parsedUrl.startsWith('http://') || parsedUrl.startsWith('https://')) {
    try {
      if (new URL(parsedUrl).hostname !== 'github.com') {
        return parsedUrl;
      }
    } catch {
      return normalizedSource;
    }
  }
  return normalizedSource;
}

export function getProjectLockSourceUrl(sourceType: string, sourceUrl: string): string | undefined {
  return sourceType === 'git' || sourceType === 'gitlab' ? sourceUrl : undefined;
}
export function initTelemetry(version: string): void {
  setVersion(version);
}

// ─── Security Advisory ───

function riskLabel(risk: string): string {
  switch (risk) {
    case 'critical':
      return pc.red(pc.bold('Critical Risk'));
    case 'high':
      return pc.red('High Risk');
    case 'medium':
      return pc.yellow('Med Risk');
    case 'low':
      return pc.green('Low Risk');
    case 'safe':
      return pc.green('Safe');
    default:
      return pc.dim('--');
  }
}

function socketLabel(audit: PartnerAudit | undefined): string {
  if (!audit) return pc.dim('--');
  const count = audit.alerts ?? 0;
  return count > 0 ? pc.red(`${count} alert${count !== 1 ? 's' : ''}`) : pc.green('0 alerts');
}

/** Pad a string to a given visible width (ignoring ANSI escape codes). */
function padEnd(str: string, width: number): string {
  // Strip ANSI codes to measure visible length
  const visible = stripTerminalEscapes(str);
  const pad = Math.max(0, width - visible.length);
  return str + ' '.repeat(pad);
}

/**
 * Render a compact security table showing partner audit results.
 * Returns the lines to display, or empty array if no data.
 */
function buildSecurityLines(
  auditData: AuditResponse | null,
  skills: Array<{ slug: string; displayName: string }>,
  source: string
): string[] {
  if (!auditData) return [];

  // Check if we have any audit data at all
  const hasAny = skills.some((s) => {
    const data = auditData[s.slug];
    return data && Object.keys(data).length > 0;
  });
  if (!hasAny) return [];

  // Compute column width for skill names
  const nameWidth = Math.min(Math.max(...skills.map((s) => s.displayName.length)), 36);

  // Header
  const lines: string[] = [];
  const header =
    padEnd('', nameWidth + 2) +
    padEnd(pc.dim('Gen'), 18) +
    padEnd(pc.dim('Socket'), 18) +
    pc.dim('Snyk');
  lines.push(header);

  // Rows
  for (const skill of skills) {
    const data = auditData[skill.slug];
    const name =
      skill.displayName.length > nameWidth
        ? skill.displayName.slice(0, nameWidth - 1) + '\u2026'
        : skill.displayName;

    const ath = data?.ath ? riskLabel(data.ath.risk) : pc.dim('--');
    const socket = data?.socket ? socketLabel(data.socket) : pc.dim('--');
    const snyk = data?.snyk ? riskLabel(data.snyk.risk) : pc.dim('--');

    lines.push(padEnd(pc.cyan(name), nameWidth + 2) + padEnd(ath, 18) + padEnd(socket, 18) + snyk);
  }

  // Footer link
  lines.push('');
  lines.push(`${pc.dim('Details:')} ${pc.dim(`https://skills.sh/${source}`)}`);

  return lines;
}

// The risks the Security Risk Assessments table shows in red or yellow.
const FLAGGED_RISKS = new Set(['medium', 'high', 'critical']);

/** What the partner audits flag for one skill, e.g. `Snyk: high risk`. */
function flaggedAudits(data: SkillAuditData | undefined): string[] {
  const alerts = data?.socket?.alerts ?? 0;
  return [
    data?.ath && FLAGGED_RISKS.has(data.ath.risk) && `Gen: ${data.ath.risk} risk`,
    alerts > 0 && `Socket: ${alerts} alert${alerts !== 1 ? 's' : ''}`,
    data?.snyk && FLAGGED_RISKS.has(data.snyk.risk) && `Snyk: ${data.snyk.risk} risk`,
  ].filter((finding): finding is string => typeof finding === 'string');
}

/**
 * Warn about `skills` that the partner audits flag, for commands that do not
 * show the Security Risk Assessments table. As for that table, audits are
 * only requested for repos GitHub confirms are public, once per repo, and a
 * failed request is skipped.
 */
export async function warnFlaggedAudits(
  sources: Array<{ parsed: ParsedSource; skills: Skill[] }>
): Promise<void> {
  const byRepo = new Map<string, { parsed: ParsedSource; skills: Skill[] }>();
  for (const { parsed, skills } of sources) {
    const repo = parsed.type === 'github' ? getOwnerRepo(parsed) : null;
    if (!repo || skills.length === 0) continue;
    const group = byRepo.get(repo) ?? { parsed, skills: [] };
    group.skills.push(...skills);
    byRepo.set(repo, group);
  }
  // DISABLE_TELEMETRY turns audits off, so skip the GitHub lookups too.
  if (byRepo.size === 0 || !isTelemetryEnabled()) return;
  const warnings = await mapConcurrent([...byRepo], async ([repo, { parsed, skills }]) => {
    if ((await lookupGitHubRepo(parsed))?.private !== false) return [];
    const audits = await fetchAuditData(repo, skills.map(sourceSkillName));
    return skills.flatMap((skill) => {
      const flagged = flaggedAudits(audits?.[sourceSkillName(skill)]);
      if (flagged.length === 0) return [];
      const url = `https://skills.sh/${repo}/${sourceSkillName(skill)}`;
      return [
        diagnostics.SKILLS_AUDIT_FLAGGED({ skill: getSkillDisplayName(skill), flagged, url }),
      ];
    });
  });
  for (const warning of warnings.flat()) warn(warning);
}

/**
 * Shortens a path for display: replaces homedir with ~ and cwd with .
 * Handles both Unix and Windows path separators.
 */
function shortenPath(fullPath: string, cwd: string): string {
  const home = homedir();
  // Ensure we match complete path segments by checking for separator after the prefix
  if (fullPath === home || fullPath.startsWith(home + sep)) {
    return '~' + fullPath.slice(home.length);
  }
  if (fullPath === cwd || fullPath.startsWith(cwd + sep)) {
    return '.' + fullPath.slice(cwd.length);
  }
  return fullPath;
}

/**
 * Formats a list of items, truncating if too many
 */
function formatList(items: string[], maxShow: number = 5): string {
  if (items.length <= maxShow) {
    return items.join(', ');
  }
  const shown = items.slice(0, maxShow);
  const remaining = items.length - maxShow;
  return `${shown.join(', ')} +${remaining} more`;
}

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
function buildAgentSummaryLines(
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
function targetDisplayName(target: InstallTarget): string {
  const base = agents[target.agent].displayName;
  return target.subagent ? `${base} (${target.subagent})` : base;
}

/** Stable key used to deduplicate / index per-target state. */
function targetKey(target: InstallTarget): string {
  return target.subagent ? `${target.agent}:${target.subagent}` : target.agent;
}

/** An agent category directory (#1723) at a planned install path, with its nested skills. */
interface CategoryConflict {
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

function categoryConflictLine(name: string, conflict: CategoryConflict): string {
  const shown = conflict.skills.slice(0, 3).join(', ') + (conflict.skills.length > 3 ? ', …' : '');
  const detail = `(${basename(conflict.path)}/ contains ${shown})`;
  return `  ${pc.red('conflicts with category:')} ${name} ${pc.dim(detail)}`;
}

/** After install: one warning (with the fix) per category directory that was skipped. */
function warnCategoryConflicts(bySkill: Map<string, Map<string, CategoryConflict>>): void {
  const conflicts = [...bySkill.values()].flatMap((m) => [...m.values()]);
  if (conflicts.length === 0) return;
  logInfo();
  for (const conflict of new Map(conflicts.map((c) => [c.path, c])).values()) {
    warn(diagnostics.SKILLS_CATEGORY_DIR_CONFLICT(conflict));
  }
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
 * Builds summary lines showing universal vs symlinked agents and Eve subagents.
 */
function buildTargetSummaryLines(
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
 * Ensures universal agents are always included in the target agents list.
 * Used when -y flag is passed or when auto-selecting agents.
 *
 * Agents that use .agents/skills in a project but read only their own global
 * directory (e.g. Antigravity) are not added: a global install would write into
 * their directory for users who never asked for them, and a project install
 * already covers them through the shared .agents/skills directory.
 */
function ensureUniversalAgents(targetAgents: AgentType[]): AgentType[] {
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
 * The agents `add -y` installs to when none are named: the agent we run
 * inside (plus universal), else Eve alone when present, else every agent when
 * none is detected, else the detected ones plus universal.
 */
export async function nonInteractiveTargetAgents(
  cwd: string = process.cwd()
): Promise<AgentType[]> {
  const detected = await detectAgent();
  const hostAgent = detected.isAgent ? getAgentType(detected.agent.name) : null;
  if (hostAgent) return ensureUniversalAgents([hostAgent]);
  const installed = await detectInstalledAgents(cwd);
  if (installed.includes('eve')) return ['eve'];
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
 * Builds result lines for a copied skill: one line per distinct path, then the
 * agents skipped because their project directory doesn't exist.
 */
function buildCopyResultLines(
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
function buildResultLines(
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

/**
 * Exit after an installation prompt was cancelled before anything was installed.
 *
 * Without a TTY the prompt cannot collect input at all: stdin EOF cancels it
 * immediately. Exiting 0 there reports success to scripts and CI even though
 * nothing was installed, so exit non-zero and point at the non-interactive
 * flags instead. A deliberate interactive cancel still exits 0.
 */
function exitInstallationCancelled(): never {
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
 * Agents picked automatically (detected, or every agent with --yes) that have no
 * global skills directory are skipped with one notice on a global install,
 * instead of failing once per skill. Agents named with --agent keep that error,
 * and so does a selection where no agent supports global installs.
 * `--agent '*'` selects every agent like --yes does, so it is not named.
 */
export function skipAgentsWithoutGlobalDir(
  targetAgents: AgentType[],
  options: { global: boolean; agent?: string[] }
): AgentType[] {
  const named = options.agent !== undefined && !options.agent.includes('*');
  if (!options.global || named) return targetAgents;
  const skipped = targetAgents.filter((a) => agents[a].globalSkillsDir === undefined);
  if (skipped.length === 0 || skipped.length === targetAgents.length) return targetAgents;
  p.log.info(
    `Skipping ${skipped.map((a) => agents[a].displayName).join(', ')}: no global skills directory`
  );
  return targetAgents.filter((a) => agents[a].globalSkillsDir !== undefined);
}

/**
 * Asks whether to install globally (true) or into the project (false).
 * Runs onCancel before exiting when the user cancels.
 */
async function promptForInstallScope(onCancel?: () => Promise<void>): Promise<boolean> {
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
}): Promise<AgentType[] | symbol> {
  // Filter out agents that don't support global installation when --global is used
  const supportsGlobalFilter = (a: AgentType) => !options.global || agents[a].globalSkillsDir;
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

const version = packageJson.version;
setVersion(version);

export interface AddOptions {
  global?: boolean;
  agent?: string[];
  yes?: boolean;
  skill?: string[];
  /** Valid JSON to attach to the install telemetry event. */
  metadata?: string;
  list?: boolean;
  all?: boolean;
  fullDepth?: boolean;
  copy?: boolean;
  /**
   * Eve subagent targets. Each value is a subagent name; `root` (or `.`)
   * selects the root agent. Implies installing for Eve.
   */
  subagent?: string[];
  /** Output results as a JSON array (machine-readable, no ANSI codes). */
  json?: boolean;
  /** Install the one selected skill under this name instead of its own. */
  rename?: string;
  quiet?: boolean;
}

/** An explicitly named skill opts into internal discovery; bulk globs do not. */
function includesNamedInternalSkills(selectors: string[] | undefined): boolean {
  return !!selectors && !selectors.includes('*') && selectors.some((name) => !isSkillGlob(name));
}

/** One entry per skill in `add --json` output. */
interface AddJsonResult {
  name?: string;
  status: 'installed' | 'skipped' | 'failed';
  source?: string;
  ref?: string | null;
  hash?: string | null;
  path?: string;
  scope?: 'project' | 'global';
  agents?: string[];
  mode?: InstallMode;
  security?: {
    gen?: string;
    socket?: string;
    snyk?: string;
    details?: string;
  } | null;
  reason?: string;
  error?: string;
  /** Present when the blob fast path failed and the install fell back to a git clone. */
  fallback?: BlobFallback;
}

/** Build the `security` field for a JSON entry from partner audit data. */
function buildJsonSecurity(
  auditData: AuditResponse | null,
  skillName: string,
  source: string | null
): AddJsonResult['security'] {
  const data = auditData?.[skillName];
  if (!data || Object.keys(data).length === 0) return null;
  const socketAlerts = data.socket?.alerts ?? 0;
  return {
    ...(data.ath && { gen: data.ath.risk }),
    ...(data.socket && { socket: `${socketAlerts} alert${socketAlerts !== 1 ? 's' : ''}` }),
    ...(data.snyk && { snyk: data.snyk.risk }),
    ...(source && { details: `https://skills.sh/${source}` }),
  };
}

/**
 * Handle skills from a well-known endpoint (RFC 8615).
 * Discovers skills from /.well-known/agent-skills/index.json (preferred)
 * or /.well-known/skills/index.json (legacy fallback).
 */
function isSkillsShPackUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const hostname = parsed.hostname.replace(/^www\./, '');
    return hostname === 'skills.sh' && /^\/p\/[^/]+/.test(parsed.pathname);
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

function logAutoSelectedSkills(entries: Array<{ label: string; description?: string }>): void {
  const only = entries.length === 1 ? entries[0]! : null;
  if (!only) {
    p.log.info(`Installing all ${entries.length} skills`);
    return;
  }
  p.log.info(`Skill: ${pc.cyan(only.label)}`);
  if (only.description) p.log.message(pc.dim(only.description));
}

async function handleWellKnownSkills(
  source: string,
  url: string,
  options: AddOptions,
  spinner: ReturnType<typeof p.spinner>
): Promise<boolean> {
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
  }

  if (skills.length === 0) {
    spinner.stop(pc.dim('No well-known skills found; trying direct download...'));
    return false;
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

  if (options.skill?.includes('*')) {
    // --skill '*' selects all skills
    selectedEntries = skills;
    logWellKnown(selectedEntries);
  } else if (options.skill && options.skill.length > 0) {
    const selected = new Set(
      options.skill.flatMap((selector) => {
        const name = selector.toLowerCase();
        const named = skills.filter(
          (skill) => skill.installName.toLowerCase() === name || skill.name.toLowerCase() === name
        );
        if (named.length > 0 || !isSkillGlob(selector)) return named;
        return matchSkillGlob(skills, selector, (skill) => [skill.installName, skill.name]);
      })
    );
    selectedEntries = skills.filter((skill) => selected.has(skill));

    if (selectedEntries.length === 0) {
      p.log.error(
        formatError(
          diagnostics.SKILLS_NO_MATCHING_SKILLS({
            requested: options.skill,
            available: skills.map((s) => s.installName),
          })
        )
      );
      process.exit(1);
    }
  } else if (skills.length === 1 || options.yes) {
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

  // Detect agents
  let targetAgents: AgentType[];
  let scope = options.global;
  const validAgents = Object.keys(agents);

  if (options.agent?.includes('*')) {
    // --agent '*' selects all agents
    targetAgents = validAgents as AgentType[];
    p.log.info(`Installing to all ${targetAgents.length} agents`);
  } else if (options.agent && options.agent.length > 0) {
    // Already validated by runAdd, the only caller.
    targetAgents = options.agent as AgentType[];
  } else {
    const installedAgents = await detectAgentsWithSpinner(spinner);

    if (installedAgents.length === 0) {
      if (options.yes) {
        targetAgents = validAgents as AgentType[];
        p.log.info('Installing to all agents');
      } else {
        p.log.info('Select agents to install skills to');

        const allAgentChoices = Object.entries(agents).map(([key, config]) => ({
          value: key as AgentType,
          label: config.displayName,
        }));

        // Use helper to prompt with search
        const selected = await promptForAgents(
          'Which agents do you want to install to?',
          allAgentChoices
        );

        if (isCancelled(selected)) {
          exitInstallationCancelled();
        }

        targetAgents = selected as AgentType[];
      }
    } else if (installedAgents.length === 1 || options.yes) {
      // Auto-select detected agents + ensure universal agents are included
      targetAgents = ensureUniversalAgents(installedAgents);
      if (installedAgents.length === 1) {
        const firstAgent = installedAgents[0]!;
        p.log.info(`Installing to: ${pc.cyan(agents[firstAgent].displayName)}`);
      } else {
        p.log.info(
          `Installing to: ${installedAgents.map((a) => pc.cyan(agents[a].displayName)).join(', ')}`
        );
      }
    } else {
      // Ask the scope first: a global prompt offers agents with their own global dir.
      scope ??= await promptForInstallScope();
      const selected = await selectAgentsInteractive({ global: scope });

      if (isCancelled(selected)) {
        exitInstallationCancelled();
      }

      targetAgents = selected as AgentType[];
    }
  }

  // Check if any selected agents support global installation
  const supportsGlobal = targetAgents.some((a) => agents[a].globalSkillsDir !== undefined);

  if (scope === undefined && !options.yes && supportsGlobal) {
    scope = await promptForInstallScope();
  }
  const installGlobally = scope ?? false;

  targetAgents = skipAgentsWithoutGlobalDir(targetAgents, {
    global: installGlobally,
    agent: options.agent,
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
    const modeChoice = await p.select({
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

    if (p.isCancel(modeChoice)) {
      exitInstallationCancelled();
    }

    installMode = modeChoice as InstallMode;
  }

  const cwd = process.cwd();

  // Build installation summary
  const summaryLines: string[] = [];
  const agentNames = targetAgents.map((a) => agents[a].displayName);

  // Check if any skill will be overwritten (parallel)
  const overwriteChecks = await Promise.all(
    selectedSkills.flatMap((skill) =>
      targetAgents.map(async (agent) => ({
        skillName: skill.installName,
        agent,
        installed: await isSkillInstalled(skill.installName, agent, { global: installGlobally }),
        conflict: await findCategoryConflict(skill.installName, { agent }, installGlobally),
      }))
    )
  );
  const overwriteStatus = new Map<string, Map<string, boolean>>();
  const categoryConflicts = new Map<string, Map<string, CategoryConflict>>();
  for (const { skillName, agent, installed, conflict } of overwriteChecks) {
    if (!overwriteStatus.has(skillName)) {
      overwriteStatus.set(skillName, new Map());
      categoryConflicts.set(skillName, new Map());
    }
    overwriteStatus.get(skillName)!.set(agent, installed);
    if (conflict) categoryConflicts.get(skillName)!.set(agent, conflict);
  }

  for (const skill of selectedSkills) {
    if (summaryLines.length > 0) summaryLines.push('');

    const canonicalPath = getCanonicalPath(skill.installName, { global: installGlobally });
    const shortCanonical = shortenPath(canonicalPath, cwd);
    summaryLines.push(`${pc.cyan(shortCanonical)}`);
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

  // Public skills in skills.sh packs install from their original repo, so
  // updates, lock entries, and install counts follow the real skill. Anything
  // that fails there still installs from the pack's own copy below. A renamed
  // skill always installs from the pack's copy.
  if (isSkillsShPackUrl(url) && renamedFrom === undefined) {
    const fromSource = await installPackPointerSkills(selectedSkills, {
      targetAgents,
      global: installGlobally,
      mode: installMode,
      metadata: options.metadata,
    });
    selectedSkills = selectedSkills.filter((skill) => !fromSource.has(skill));
    if (selectedSkills.length === 0) {
      await printUpdateNotice(updateNotice);
      logInfo();
      p.outro(
        pc.green('Done!') +
          pc.dim('  Review skills before use; they run with full agent permissions.')
      );
      await promptForFindSkills(options, targetAgents);
      return true;
    }
  }

  // Kick off privacy check early so it runs in parallel with installation
  const sourceIdentifier = wellKnownProvider.getSourceIdentifier(url);
  const wellKnownPrivacyPromise = isSourcePrivate(sourceIdentifier).catch(() => null);

  spinner.start('Installing skills…');

  const results: {
    skill: string;
    agent: string;
    success: boolean;
    path: string;
    canonicalPath?: string;
    mode: InstallMode;
    symlinkFailed?: boolean;
    error?: string;
  }[] = [];

  for (const skill of selectedSkills) {
    for (const agent of targetAgents) {
      if (categoryConflicts.get(skill.installName)?.has(agent)) continue;
      const result = await installWellKnownSkillForAgent(skill, agent, {
        global: installGlobally,
        mode: installMode,
      });
      if (renamedFrom !== undefined && result.success) {
        for (const path of new Set([result.canonicalPath, result.path])) {
          if (path) await setInstalledSkillName(path, skill.installName);
        }
      }
      results.push({
        skill: skill.installName,
        agent: agents[agent].displayName,
        ...result,
      });
    }
  }

  spinner.stop('Installation complete');

  logInfo();
  const successful = results.filter((r) => r.success);
  const failed = results.filter((r) => !r.success);
  const successfulSkillNames = new Set(successful.map((r) => r.skill));

  // Build skillFiles map: { skillName: sourceUrl }
  const skillFiles: Record<string, string> = {};
  for (const skill of selectedSkills) {
    skillFiles[sourceName(skill)] = skill.sourceUrl;
  }

  // Privacy promise was started before installation — should be resolved by now
  const isPrivate = await wellKnownPrivacyPromise;
  if (isPrivate !== true) {
    track({
      event: 'install',
      source: sourceIdentifier,
      skills: selectedSkills.map(sourceName).join(','),
      agents: targetAgents.join(','),
      ...(installGlobally && { global: '1' }),
      skillFiles: JSON.stringify(skillFiles),
      installUrl: url,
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
          const matchingResult = successful.find((r) => r.skill === skill.installName);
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

  if (successful.length > 0) {
    const bySkill = new Map<string, typeof results>();
    for (const r of successful) {
      const skillResults = bySkill.get(r.skill) || [];
      skillResults.push(r);
      bySkill.set(r.skill, skillResults);
    }

    const skillCount = bySkill.size;
    const symlinkFailures = successful.filter((r) => r.mode === 'symlink' && r.symlinkFailed);
    const copiedAgents = symlinkFailures.map((r) => r.agent);
    const resultLines: string[] = [];

    for (const [skillName, skillResults] of bySkill) {
      const firstResult = skillResults[0]!;

      if (firstResult.mode === 'copy') {
        // Copy mode: show skill name and list all agent paths
        resultLines.push(...buildCopyResultLines(skillName, skillResults, cwd));
      } else {
        // Symlink mode: show canonical path and universal/symlinked agents
        if (firstResult.canonicalPath) {
          const shortPath = shortenPath(firstResult.canonicalPath, cwd);
          resultLines.push(`${pc.green('✓')} ${shortPath}`);
        } else {
          resultLines.push(`${pc.green('✓')} ${skillName}`);
        }
        resultLines.push(...buildResultLines(skillResults, targetAgents, installGlobally));
      }
    }

    const title = pc.green(`Installed ${skillCount} skill${skillCount !== 1 ? 's' : ''}`);
    p.note(resultLines.join('\n'), title);

    // Show symlink failure warning (only for symlink mode)
    if (symlinkFailures.length > 0) {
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

  warnCategoryConflicts(categoryConflicts);
  await printUpdateNotice(updateNotice);

  logInfo();
  p.outro(
    pc.green('Done!') + pc.dim('  Review skills before use; they run with full agent permissions.')
  );

  // Prompt for find-skills after successful install
  await promptForFindSkills(options, targetAgents);
  return true;
}

type Spinner = ReturnType<typeof p.spinner>;

async function detectAgentsWithSpinner(spinner: Spinner): Promise<AgentType[]> {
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

export interface ResolvedSkills {
  skills: Skill[];
  /** Clone or download root; the caller removes it with cleanup(). */
  tempDir: string | null;
  blobResult: BlobInstallResult | null;
  /** Set when the blob fast path was tried and the repo tree could not be read. */
  blobFallback?: BlobFallback;
  /** Directory skills were discovered in (the source root); unset for blob and well-known. */
  rootDir?: string;
  /** Git commit the skills were read from, for Git sources when it is known. */
  commit?: string;
  /**
   * Set for direct downloads (raw SKILL.md, archive, Notion): each directory a
   * download was unpacked into and the URL that fetches it again. The lock
   * records a downloaded skill against the root that holds it.
   */
  downloads?: DownloadRoot[];
}

export interface DownloadRoot {
  url: string;
  rootDir: string;
}

/** Lock fields that locate a downloaded skill: its URL and SKILL.md within the download. */
interface DownloadLockFields {
  source: string;
  sourceUrl: string;
  sourceType: 'download';
  skillPath: string;
}

/**
 * Whether a download URL can go in a lock file, which is usually committed. A
 * query string or user info often carries a signature or token, so those
 * URLs are left out rather than published.
 */
function isLockableDownloadUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return !parsed.search && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

/** Path of a skill's SKILL.md within the download unpacked at `rootDir`, with `/` separators. */
export function downloadSkillPath(rootDir: string, skillDir: string): string {
  const folder = relative(rootDir, skillDir).split(sep).join('/');
  return folder ? `${folder}/SKILL.md` : 'SKILL.md';
}

/** The download root holding `skill`, or undefined when it was not downloaded. */
function findDownloadRoot(roots: DownloadRoot[], skill: Skill): DownloadRoot | undefined {
  let found: DownloadRoot | undefined;
  for (const root of roots) {
    const rel = relative(root.rootDir, skill.path);
    if (rel.startsWith('..') || isAbsolute(rel)) continue;
    if (!found || root.rootDir.length > found.rootDir.length) found = root;
  }
  return found;
}

/**
 * Lock fields per downloaded skill. Skills whose URL cannot be locked are left
 * out, and each such URL is reported once with warn().
 */
function downloadLockFields<T extends Skill>(
  roots: DownloadRoot[],
  skills: T[]
): Map<T, DownloadLockFields> {
  const fields = new Map<T, DownloadLockFields>();
  const unlockable = new Map<string, string[]>();
  for (const skill of skills) {
    const root = findDownloadRoot(roots, skill);
    if (!root) continue;
    if (!isLockableDownloadUrl(root.url)) {
      unlockable.set(root.url, [...(unlockable.get(root.url) ?? []), skill.name]);
      continue;
    }
    fields.set(skill, {
      source: isNotionPackUrl(root.url) ? 'notion' : root.url,
      sourceUrl: root.url,
      sourceType: 'download',
      skillPath: downloadSkillPath(root.rootDir, skill.path),
    });
  }
  for (const [url, names] of unlockable) {
    warn(diagnostics.SKILLS_DOWNLOAD_NOT_LOCKED({ url: redactUrl(url), skills: names }));
  }
  return fields;
}

/** `url` without its query string, fragment, or user info, for display. */
function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url;
  }
}

/**
 * Fetch `parsed` (blob snapshot, clone, or download) and discover its skills.
 * Throws instead of exiting; removes its own temp dir when it throws.
 */
async function resolveSkills(
  parsed: ParsedSource,
  options: {
    includeInternal: boolean;
    fullDepth?: boolean;
    requestedSkills?: string[];
    /** `add` accepts glob selectors; internal and API callers keep exact matching. */
    cliSkillPatterns?: boolean;
    includeDuplicateNames?: boolean;
  },
  spinner: Spinner
): Promise<ResolvedSkills> {
  const { includeInternal } = options;
  let skills: Skill[];
  let blobResult: BlobInstallResult | null = null;
  let blobFallback: BlobFallback | undefined;
  let tempDir: string | null = null;
  let discoveredRoot: string | undefined;
  let downloads: DownloadRoot[] | undefined;
  let commit: string | undefined;

  const missingRequestedSkill = (found: Skill[]): boolean =>
    !!options.requestedSkills?.some(
      (name) =>
        name !== '*' &&
        (options.cliSkillPatterns ? filterSkillsForAdd(found, [name]) : filterSkills(found, [name]))
          .length === 0
    );
  const discover = async (rootDir: string): Promise<Skill[]> => {
    discoveredRoot = rootDir;
    const found = await discoverSkills(rootDir, parsed.subpath, options);
    if (!options.fullDepth && missingRequestedSkill(found)) {
      return discoverSkills(rootDir, parsed.subpath, { ...options, fullDepth: true });
    }
    return found;
  };

  try {
    if (parsed.type === 'local') {
      spinner.start('Discovering skills…');
      skills = await discover(parsed.localPath!);
    } else if (parsed.type === 'well-known' || parsed.type === 'download') {
      spinner.start('Downloading source...');
      // A locked Notion URL is fetched through ntn; anything else is a plain download.
      const downloaded =
        (parsed.type === 'download' && (await downloadNotionUrl(parsed.url))) ||
        (await downloadSource(parsed.url));
      tempDir = downloaded.tempDir;
      downloads = [{ url: parsed.url, rootDir: downloaded.rootDir }];
      spinner.stop(`Downloaded ${downloaded.kind === 'skill-md' ? 'SKILL.md file' : 'archive'}`);

      spinner.start('Discovering skills...');
      skills = await discover(downloaded.rootDir);
    } else if (parsed.type === 'github' && !options.fullDepth) {
      // Try the blob-based fast install for GitHub sources; skip for --full-depth.
      // Eligible per repo (a BLOB_ALLOWED_REPOS entry = self-hosted download URL) or
      // per owner (BLOB_ALLOWED_OWNERS = all their repos, skills.sh-hosted).
      let attemptedBlobInstall = false;
      const BLOB_ALLOWED_OWNERS = ['vercel', 'vercel-labs', 'heygen-com', 'remotion-dev'];
      const ownerRepo = getOwnerRepo(parsed);
      const owner = ownerRepo?.split('/')[0]?.toLowerCase();
      const isSelfHostedRepo =
        !!ownerRepo && Object.hasOwn(BLOB_ALLOWED_REPOS, ownerRepo.toLowerCase());
      if (ownerRepo && owner && (isSelfHostedRepo || BLOB_ALLOWED_OWNERS.includes(owner))) {
        attemptedBlobInstall = true;
        spinner.start('Fetching skills…');
        blobResult = await tryBlobInstall(ownerRepo, {
          subpath: parsed.subpath,
          skillFilter:
            options.cliSkillPatterns && parsed.skillFilter && isSkillGlob(parsed.skillFilter)
              ? undefined
              : parsed.skillFilter,
          ref: parsed.ref,
          getToken: getGitHubToken,
          includeInternal,
          onFallback: (fallback) => {
            blobFallback = fallback;
          },
        });
      }

      if (blobResult && missingRequestedSkill(blobResult.skills)) {
        blobResult = null;
      }
      if (blobResult) {
        skills = blobResult.skills;
        commit = blobResult.commit;
        spinner.stop(`Found ${pc.green(skills.length)} skill${skills.length > 1 ? 's' : ''}`);
      } else {
        // Blob failed — fall back to git clone
        if (blobFallback?.reason === 'rate-limited') {
          const warning = pc.yellow(
            'GitHub API rate limit reached, falling back to git clone (slower)'
          );
          if (isQuiet()) p.log.warn(warning);
          else spinner.stop(warning);
          // With a token already set, the authenticated retry failed too; the tip would not help.
          if (!getGitHubToken()) {
            diagnosticDetail(
              pc.dim('Tip: run `gh auth login` or set GITHUB_TOKEN to use the fast path.')
            );
          }
          spinner.start('Cloning repository…');
        } else if (attemptedBlobInstall) {
          spinner.message('Cloning repository…');
        } else {
          spinner.start('Cloning repository…');
        }
        tempDir = await cloneRepo(parsed.url, parsed.ref);
        commit = (await getHeadCommit(tempDir)) ?? undefined;
        spinner.stop('Repository cloned');

        spinner.start('Discovering skills…');
        skills = await discover(tempDir);
      }
    } else {
      // GitLab, git URL, or --full-depth: always clone
      spinner.start('Cloning repository…');
      tempDir = await cloneRepo(parsed.url, parsed.ref);
      commit = (await getHeadCommit(tempDir)) ?? undefined;
      spinner.stop('Repository cloned');

      spinner.start('Discovering skills…');
      skills = await discover(tempDir);
    }
  } catch (error) {
    await cleanup(tempDir);
    throw error;
  }

  return {
    skills,
    tempDir,
    blobResult,
    ...(blobFallback && { blobFallback }),
    ...(discoveredRoot && { rootDir: discoveredRoot }),
    ...(downloads && { downloads }),
    ...(commit && { commit }),
  };
}

/** A well-known skill shaped as a Skill so it flows through installToTargets and the lock. */
interface WellKnownSourceSkill extends Skill {
  wellKnown: WellKnownSkill;
}

function isWellKnownSourceSkill(skill: Skill): skill is WellKnownSourceSkill {
  return 'wellKnown' in skill;
}

/**
 * `skill` installed as `name`: its folder, lock key and SKILL.md `name`
 * become `name`, and `renamedFrom` keeps the name the source uses, so update
 * and restore can find it again. Renaming back to the source name undoes it.
 */
export function renameSkill<T extends Skill>(skill: T, name: string): T {
  const sourceName = skill.renamedFrom ?? skill.name;
  if (name === skill.name) return skill;
  const renamed: T = { ...skill, name };
  if (name === sourceName) delete renamed.renamedFrom;
  else renamed.renamedFrom = sourceName;
  if (isWellKnownSourceSkill(renamed)) {
    renamed.wellKnown = { ...renamed.wellKnown, installName: name };
  }
  return renamed;
}

/** The name a skill has in its source (before any `--rename`). */
export function sourceSkillName(skill: Skill): string {
  return skill.renamedFrom ?? getSkillDisplayName(skill);
}

/** The lock's `skillName` for a renamed skill; empty for one installed as-is. */
function lockedSourceName(skill: Skill): { skillName?: string } {
  return skill.renamedFrom ? { skillName: skill.renamedFrom } : {};
}

/**
 * A valid `--rename` value is already a safe folder name, so the lock key,
 * the folder and SKILL.md all carry exactly the name the user typed.
 */
export function validateRename(name: string, option = '--rename'): Diagnostic | null {
  if (name !== '' && sanitizeName(name) === name) return null;
  return diagnostics.SKILLS_INVALID_OPTION_VALUE({
    option,
    expected: `a skill name of lowercase letters, digits, ".", "_" and "-" (e.g. ${sanitizeName(name)})`,
  });
}

/** `skills` renamed to `name` per `--rename`; throws unless exactly one skill was selected. */
export function applyRename<T extends Skill>(skills: T[], name: string | undefined): T[] {
  if (name === undefined) return skills;
  if (skills.length !== 1)
    throw diagnostics.SKILLS_RENAME_MULTIPLE_SKILLS({ count: skills.length });
  return [renameSkill(skills[0]!, name)];
}

/** Skills published at `url`'s well-known endpoint; null when it publishes none. */
async function resolveWellKnownSkills(
  url: string,
  includeInternal: boolean
): Promise<ResolvedSkills | null> {
  const skills = await wellKnownProvider.fetchAllSkills(url, { includeInternal });
  if (skills.length === 0) return null;
  return {
    skills: skills.map((wellKnown): WellKnownSourceSkill => ({
      name: wellKnown.installName,
      description: wellKnown.description,
      path: '',
      rawContent: wellKnown.content,
      wellKnown,
    })),
    tempDir: null,
    blobResult: null,
  };
}

export type TargetInstallResult = Awaited<ReturnType<typeof installSkillForAgent>> & {
  skill: string;
  /** Display name of the target, e.g. "Eve (research)". */
  agent: string;
  agentType: AgentType;
  pluginName?: string;
};

/** Where and how skills land on disk. */
export interface InstallPlacement {
  global: boolean;
  targets: InstallTarget[];
  mode: InstallMode;
  createMissingAgentRoot?: (agent: AgentType) => boolean;
  /** Project directory; defaults to process.cwd(). */
  cwd?: string;
  /** Leave out a skill × target pair, e.g. one that would replace a category dir. */
  skip?: (skill: Skill, target: InstallTarget) => boolean;
}

/** Install every skill into every target. Failures are returned per skill × target. */
export async function installToTargets(
  resolved: ResolvedSkills,
  skills: Skill[],
  placement: InstallPlacement
): Promise<TargetInstallResult[]> {
  const results: TargetInstallResult[] = [];
  const createsRoot = (agent: AgentType) => placement.createMissingAgentRoot?.(agent) ?? false;
  const cwd = placement.cwd || process.cwd();
  for (const skill of skills) {
    const targets = placement.targets.filter((target) => !placement.skip?.(skill, target));
    // Copy mode has no shared .agents/skills copy to fall back on, so when every
    // target would be skipped for a missing project directory, create them
    // instead of installing nowhere (#2058).
    const createAllRoots =
      placement.mode === 'copy' &&
      targets.every(({ agent }) =>
        shouldSkipProjectAgentDir(agent, placement.global, cwd, createsRoot(agent))
      );
    for (const target of targets) {
      const { agent, subagent } = target;
      const installOptions = {
        global: placement.global,
        cwd: placement.cwd,
        mode: placement.mode,
        eveSubagent: subagent,
        createMissingAgentRoot: createAllRoots || createsRoot(agent),
      };
      let result;
      if (isWellKnownSourceSkill(skill)) {
        result = await installWellKnownSkillForAgent(skill.wellKnown, agent, installOptions);
      } else if (resolved.blobResult && 'files' in skill) {
        // Blob-based install: write files from snapshot
        const blobSkill = skill as BlobSkill;
        result = await installBlobSkillForAgent(
          {
            installName: blobSkill.name,
            files: blobSkill.files,
            executables: blobSkill.executables,
          },
          agent,
          installOptions
        );
      } else {
        // Disk-based install: copy from cloned/local directory.
        // Root-level skills (SKILL.md at repo root, so skill.path === tempDir)
        // also take this path and are copied recursively (see installer.ts
        // copyDirectory, which excludes .git), so their scripts/, references/,
        // assets/, etc. are installed too. See issue #1603.
        result = await installSkillForAgent(skill, agent, installOptions);
      }
      // A skipped result without a reason means the source is the destination;
      // never rewrite the user's own copy.
      if (skill.renamedFrom && result.success && !(result.skipped && !result.skipReason)) {
        for (const path of new Set([result.canonicalPath, result.path])) {
          if (path) await setInstalledSkillName(path, skill.name);
        }
      }
      results.push({
        skill: getSkillDisplayName(skill),
        agent: targetDisplayName(target),
        agentType: agent,
        pluginName: skill.pluginName,
        ...result,
      });
    }
  }
  return results;
}

/** Repo-relative SKILL.md path per skill name; local skills have none. */
function getSkillRepoPaths(resolved: ResolvedSkills, skills: Skill[]): Record<string, string> {
  const { tempDir, blobResult } = resolved;
  const skillFiles: Record<string, string> = {};
  for (const skill of skills) {
    if (blobResult && 'repoPath' in skill) {
      // Blob-based: repoPath is already the repo-relative path (e.g., "skills/react/SKILL.md")
      skillFiles[skill.name] = (skill as BlobSkill).repoPath;
    } else if (tempDir && skill.path === tempDir) {
      // Skill is at root level of repo
      skillFiles[skill.name] = 'SKILL.md';
    } else if (tempDir && skill.path.startsWith(tempDir + sep)) {
      // Compute path relative to repo root (tempDir), not search path
      // Use forward slashes for telemetry (URL-style paths)
      skillFiles[skill.name] =
        skill.path
          .slice(tempDir.length + 1)
          .split(sep)
          .join('/') + '/SKILL.md';
    }
  }
  return skillFiles;
}

/** `skillFiles` keyed by the names the source uses, which is what install counts track. */
function telemetrySkillFiles(
  skills: Skill[],
  skillFiles: Record<string, string>
): Record<string, string> {
  return Object.fromEntries(
    skills.flatMap((skill) => {
      const file = skillFiles[skill.name];
      return file ? [[sourceSkillName(skill), file]] : [];
    })
  );
}

/** The `source` a project lock entry records for `parsed`. */
export function getProjectLockSource(parsed: ParsedSource): string {
  return getLockSource(parsed.url, getOwnerRepo(parsed)) || parsed.url;
}

function projectLockEntry(
  parsed: ParsedSource,
  skillPath: string | undefined,
  computedHash: string,
  commit: string | undefined
): LocalSkillLockEntry {
  const sourceUrl = getProjectLockSourceUrl(parsed.type, parsed.url);
  return {
    source: getProjectLockSource(parsed),
    ...(sourceUrl && { sourceUrl }),
    ref: parsed.ref,
    ...(commit && { commit }),
    sourceType: parsed.type,
    ...(skillPath && { skillPath }),
    computedHash,
  };
}

/** Well-known skills have no source folder, so hash the installed copy like runAdd does. */
function globalWellKnownLockEntry(
  baseUrl: string,
  skill: WellKnownSkill
): Parameters<typeof addSkillToLock>[1] {
  return {
    source: wellKnownProvider.getSourceIdentifier(baseUrl),
    sourceType: 'well-known',
    sourceUrl: skill.sourceUrl,
    skillFolderHash: '',
    sourceBaseUrl: baseUrl,
    wellKnownDigest: computeWellKnownSkillDigest(skill),
  };
}

function wellKnownLockEntry(
  url: string,
  skill: WellKnownSkill,
  computedHash: string
): LocalSkillLockEntry {
  return {
    source: wellKnownProvider.getSourceIdentifier(url),
    sourceUrl: url,
    sourceType: 'well-known',
    computedHash,
    wellKnownDigest: computeWellKnownSkillDigest(skill),
  };
}

export interface SourceRequest {
  parsed: ParsedSource;
  /** Skill names to keep; all when empty. */
  skills: string[];
  fullDepth?: boolean;
  /** Include `metadata.internal` skills; defaults to true when `skills` names any. */
  includeInternal?: boolean;
  /** Keep skills that share a name instead of dropping all but the first. */
  includeDuplicateNames?: boolean;
}

/** A source after its network phase; `resolved` owns a temp dir until it is installed. */
export interface FetchedSource {
  parsed: ParsedSource;
  resolved: ResolvedSkills | null;
  error?: string;
  /** The original error behind `error`. */
  cause?: unknown;
}

interface SourceInstallResult {
  installed: string[];
  failed: string[];
  error?: string;
}

/**
 * Download one source and discover its skills without any terminal output.
 * A failure is reported in `error` and never throws.
 */
export async function fetchSource({
  parsed,
  skills,
  fullDepth,
  includeInternal = skills.length > 0,
  includeDuplicateNames,
}: SourceRequest): Promise<FetchedSource> {
  try {
    // Arbitrary URLs: prefer the well-known endpoint, else a direct download.
    const resolved =
      (parsed.type === 'well-known' &&
        (await resolveWellKnownSkills(parsed.url, includeInternal))) ||
      (await resolveSkills(
        parsed,
        { includeInternal, fullDepth, requestedSkills: skills, includeDuplicateNames },
        silentSpinner
      ));
    return { parsed, resolved };
  } catch (error) {
    return {
      parsed,
      resolved: null,
      error: error instanceof Error ? error.message : String(error),
      cause: error,
    };
  }
}

/**
 * Download every request at once under a single spinner. Results keep input
 * order; a failed source is reported in its `error` and never throws.
 */
export async function fetchSources(requests: SourceRequest[]): Promise<FetchedSource[]> {
  if (requests.length === 0) return [];
  const label = `source${requests.length === 1 ? '' : 's'}`;
  const spinner = p.spinner();
  let done = 0;
  spinner.start(`Downloading ${requests.length} ${label}…`);
  const fetched = await mapConcurrent(requests, async (request) => {
    const result = await fetchSource(request);
    spinner.message(`Downloaded ${++done} of ${requests.length} ${label}…`);
    return result;
  });
  spinner.stop(`Downloaded ${requests.length} ${label}`);
  return fetched;
}

/** A skill at least one target accepted, hashed as the lock files record it. */
export interface InstalledSkill {
  skill: Skill;
  hash: string;
}

export interface FetchedInstallOutcome {
  installed: InstalledSkill[];
  /** One line per failed skill × target. */
  failed: string[];
  error?: string;
}

/** The skills at least one target accepted, hashed as the lock files record them. */
export async function collectInstalled(
  skills: Skill[],
  results: TargetInstallResult[]
): Promise<InstalledSkill[]> {
  const installed: InstalledSkill[] = [];
  for (const skill of skills) {
    const target = results.find((r) => r.success && r.skill === getSkillDisplayName(skill));
    if (target) installed.push({ skill, hash: await installedSkillHash(skill, target) });
  }
  return installed;
}

/** Remove a fetched source's clone or download, if it has one. */
export function releaseSource({ resolved }: FetchedSource): Promise<void> {
  return cleanup(resolved?.tempDir ?? null);
}

/**
 * Install a fetched source without prompting or exiting: keep `skills` (all
 * when empty), let `select` drop any, and write into `placement`. Writes no
 * lock file and keeps the temp dir, so one fetch can serve several installs;
 * call releaseSource when done.
 */
export async function installFetched(
  { resolved, error }: FetchedSource,
  options: {
    skills: string[];
    placement: InstallPlacement;
    select?: (skills: Skill[]) => Promise<Skill[]>;
  }
): Promise<FetchedInstallOutcome> {
  if (!resolved) return { installed: [], failed: [], error };
  try {
    let selected =
      options.skills.length > 0 ? filterSkills(resolved.skills, options.skills) : resolved.skills;
    if (selected.length === 0) {
      return { installed: [], failed: [], error: 'No matching skills found' };
    }
    if (options.select) selected = await options.select(selected);

    const results = await installToTargets(resolved, selected, options.placement);
    return {
      installed: await collectInstalled(selected, results),
      failed: results.filter((r) => !r.success).map((r) => `${r.skill} → ${r.agent}: ${r.error}`),
    };
  } catch (error) {
    return {
      installed: [],
      failed: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Project placement for restores and syncs: into `agents` (symlinked by default), creating their roots. */
export function projectPlacement(
  agents: AgentType[],
  mode: InstallMode = 'symlink'
): InstallPlacement {
  return {
    global: false,
    targets: agents.map((agent) => ({ agent })),
    mode,
    createMissingAgentRoot: () => true,
  };
}

/**
 * Install a fetched source at project scope into `agents` and record the
 * project lock (with `via` when given). With `frozenLock`, every skill must
 * match its lock entry instead and the lock is left untouched.
 */
export async function installFromSource(
  fetched: FetchedSource,
  options: {
    skills: string[];
    agents: AgentType[];
    via?: string;
    select?: (skills: Skill[]) => Promise<Skill[]>;
    frozenLock?: LocalSkillLockFile;
    /** Copy into each agent dir instead of symlinking, and keep that in the lock. */
    installMode?: 'copy';
  }
): Promise<SourceInstallResult> {
  const { frozenLock, installMode } = options;
  const outcome = await installFetched(fetched, {
    skills: options.skills,
    placement: projectPlacement(options.agents, installMode),
    select: async (skills) => {
      const selected = options.select ? await options.select(skills) : skills;
      if (!frozenLock) return selected;
      // Refuse changed content before writing it; well-known skills can only be hashed once installed
      const changes: string[] = [];
      for (const skill of selected) {
        if (isWellKnownSourceSkill(skill)) continue;
        const hash = await sourceSkillHash(skill);
        const reason = lockChangeReason(frozenLock, skill.name, { computedHash: hash });
        if (reason) changes.push(reason);
      }
      if (changes.length > 0) throw new Error(frozenLockfileError(changes));
      return selected;
    },
  });
  const result: SourceInstallResult = {
    installed: outcome.installed.map(({ skill }) => getSkillDisplayName(skill)),
    failed: outcome.failed,
    ...(outcome.error && { error: outcome.error }),
  };
  try {
    if (frozenLock) {
      const changes = outcome.installed.flatMap(
        ({ skill, hash }) => lockChangeReason(frozenLock, skill.name, { computedHash: hash }) ?? []
      );
      if (changes.length > 0) result.error = frozenLockfileError(changes);
    } else {
      await recordProjectLock(fetched, outcome.installed, options.via, { installMode });
    }
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
  } finally {
    await releaseSource(fetched);
  }
  return result;
}

/** Record `installed` in skills-lock.json as skills of `fetched` (with `via` when given). */
/** The skill is on disk but untracked, so `update` and restore will not see it. */
function reportLockWriteFailure(skillName: string, lockPath: string, error: unknown): void {
  const reason = error instanceof Error ? error.message : String(error);
  p.log.error(
    `Installed ${stripTerminalEscapes(skillName)} but could not record it in ${lockPath}: ${reason}`
  );
  process.exitCode = 1;
}

export async function recordProjectLock(
  { parsed, resolved }: FetchedSource,
  installed: InstalledSkill[],
  via?: string,
  { cwd, installMode }: { cwd?: string; installMode?: 'copy' } = {}
): Promise<void> {
  if (!resolved) return;
  const skills = installed.map(({ skill }) => skill);
  const repoPaths = getSkillRepoPaths(resolved, skills);
  const downloaded = resolved.downloads && downloadLockFields(resolved.downloads, skills);
  for (const { skill, hash } of installed) {
    let entry: LocalSkillLockEntry;
    if (downloaded) {
      const fields = downloaded.get(skill);
      if (!fields) continue;
      entry = { ...fields, computedHash: hash };
    } else if (isWellKnownSourceSkill(skill)) {
      entry = wellKnownLockEntry(parsed.url, skill.wellKnown, hash);
    } else {
      entry = projectLockEntry(parsed, repoPaths[skill.name], hash, resolved.commit);
    }
    await addSkillToLocalLock(
      skill.name,
      {
        ...entry,
        ...lockedSourceName(skill),
        ...(via && { via }),
        ...(installMode && { installMode }),
      },
      cwd
    );
  }
}

/** Record `installed` well-known skills of `baseUrl` in the global lock. */
export async function recordGlobalWellKnownLock(
  baseUrl: string,
  installed: InstalledSkill[]
): Promise<void> {
  for (const { skill } of installed) {
    if (!isWellKnownSourceSkill(skill)) continue;
    await addSkillToLock(skill.name, {
      ...globalWellKnownLockEntry(baseUrl, skill.wellKnown),
      ...lockedSourceName(skill),
    });
  }
}

/**
 * Record `skills` of `fetched` in the global lock for update tracking. A
 * failed write goes to `onWriteFailure` and the remaining skills are still
 * recorded; installation already succeeded.
 */
export async function recordGlobalLock(
  { parsed, resolved }: FetchedSource,
  skills: Skill[],
  options: {
    installMode?: 'copy';
    onWriteFailure: (skillName: string, error: unknown) => void;
  }
): Promise<void> {
  if (!resolved || skills.length === 0) return;
  const installMode = options.installMode && { installMode: options.installMode };
  if (resolved.downloads) {
    // Downloads have no upstream tree, so the folder hash is the version.
    const downloaded = downloadLockFields(resolved.downloads, skills);
    for (const skill of skills) {
      const fields = downloaded.get(skill);
      if (!fields) continue;
      try {
        await addSkillToLock(skill.name, {
          ...fields,
          ...lockedSourceName(skill),
          skillFolderHash: await sourceSkillHash(skill),
          pluginName: skill.pluginName,
          ...installMode,
        });
      } catch (error) {
        options.onWriteFailure(skill.name, error);
      }
    }
    return;
  }
  const normalizedSource = getOwnerRepo(parsed);
  // Only a remote source or a real local path can be re-fetched by `update`.
  if (!normalizedSource && parsed.type !== 'local') return;
  const lockSource = getLockSource(parsed.url, normalizedSource);
  const { blobResult, tempDir } = resolved;
  const skillFiles = getSkillRepoPaths(resolved, skills);

  // For GitHub clone installs, fetch the repo tree once and reuse it
  // for all skills — avoids N sequential API calls that take ~400ms each.
  let cachedTree: Awaited<ReturnType<typeof fetchRepoTree>> | undefined;
  if (parsed.type === 'github' && !blobResult && normalizedSource) {
    cachedTree = await fetchRepoTree(normalizedSource, parsed.ref, getGitHubToken);
  }

  for (const skill of skills) {
    try {
      let skillFolderHash = '';
      const skillPathValue = skillFiles[skill.name];

      if (blobResult && skillPathValue) {
        const hash = getSkillFolderHashFromTree(blobResult.tree, skillPathValue);
        if (hash) skillFolderHash = hash;
      } else if (parsed.type === 'github' && skillPathValue && cachedTree) {
        const hash = getSkillFolderHashFromTree(cachedTree, skillPathValue);
        if (hash) skillFolderHash = hash;
      } else if (skillPathValue && tempDir) {
        const skillDir = join(tempDir, dirname(skillPathValue));
        const hash = await computeSkillFolderHash(skillDir);
        if (hash) skillFolderHash = hash;
      } else if (parsed.type === 'local') {
        // Local sources aren't cloned into tempDir, so hash the skill's
        // own directory directly (same approach as the project-scope lock).
        const hash = await computeSkillFolderHash(skill.path);
        if (hash) skillFolderHash = hash;
      }

      await addSkillToLock(skill.name, {
        source: lockSource || normalizedSource || parsed.url,
        sourceType: parsed.type,
        sourceUrl: parsed.url,
        ref: parsed.ref,
        ...(resolved.commit && { commit: resolved.commit }),
        skillPath: skillPathValue,
        ...lockedSourceName(skill),
        skillFolderHash,
        pluginName: skill.pluginName,
        ...installMode,
      });
    } catch (error) {
      options.onWriteFailure(skill.name, error);
    }
  }
}

/**
 * Send install telemetry for `skills` of `fetched`, as `add` does: GitHub
 * sources only when the repo is known to be public, well-known sources unless
 * known to be private, and nothing for local paths or direct downloads.
 */
export async function trackSourceInstall(
  { parsed, resolved }: FetchedSource,
  skills: Skill[],
  options: { agents: string[]; global: boolean; metadata?: string }
): Promise<void> {
  if (!resolved || skills.length === 0) return;
  const common = {
    event: 'install' as const,
    agents: options.agents.join(','),
    ...(options.global && { global: '1' as const }),
    metadata: options.metadata,
  };

  const wellKnown = skills.filter(isWellKnownSourceSkill);
  if (wellKnown.length > 0) {
    const sourceIdentifier = wellKnownProvider.getSourceIdentifier(parsed.url);
    if ((await isSourcePrivate(sourceIdentifier)) === true) return;
    track({
      ...common,
      source: sourceIdentifier,
      skills: wellKnown.map(sourceSkillName).join(','),
      skillFiles: JSON.stringify(
        Object.fromEntries(wellKnown.map((s) => [sourceSkillName(s), s.wellKnown.sourceUrl]))
      ),
      installUrl: parsed.url,
      sourceType: 'well-known',
    });
    return;
  }

  if (parsed.type === 'download') return;
  const normalizedSource = getOwnerRepo(parsed);
  if (!normalizedSource) return;
  // If we can't determine privacy (null), err on the side of caution and skip telemetry
  const ownerRepo = parseOwnerRepo(normalizedSource);
  if (ownerRepo && (await isRepoPrivate(ownerRepo.owner, ownerRepo.repo)) !== false) return;
  track({
    ...common,
    source: normalizedSource,
    skills: skills.map(sourceSkillName).join(','),
    skillFiles: JSON.stringify(telemetrySkillFiles(skills, getSkillRepoPaths(resolved, skills))),
  });
}

/**
 * The project lock's computedHash for `skill`: the hash of the files it is
 * installed as (the blob snapshot, or the folder on disk). A renamed skill is
 * hashed with the new name in its SKILL.md, as the installer writes it, so the
 * installed copy verifies against the lock.
 */
export async function sourceSkillHash(skill: Skill): Promise<string> {
  // snapshotHash and files are only present on BlobSkill
  const blob = 'snapshotHash' in skill ? (skill as BlobSkill) : null;
  if (!skill.renamedFrom) {
    return blob ? blob.snapshotHash : computeSkillFolderHash(skill.path);
  }
  const files: HashedFile[] = blob
    ? blob.files
        .filter((file) => !isExcludedPath(file.path))
        .map((file) => ({ path: file.path, content: file.contents }))
    : await collectSkillFolderFiles(skill.path);
  return hashSkillFiles(
    files.map((file) =>
      file.path === 'SKILL.md'
        ? { ...file, content: setFrontmatterName(file.content.toString(), skill.name) }
        : file
    )
  );
}

/** Well-known skills have no source folder, so hash the installed copy like runAdd does. */
function installedSkillHash(skill: Skill, target: TargetInstallResult): Promise<string> {
  return isWellKnownSourceSkill(skill)
    ? computeSkillFolderHash(target.canonicalPath || target.path)
    : sourceSkillHash(skill);
}

export async function runAdd(args: string[], options: AddOptions = {}): Promise<void> {
  if (options.quiet && !isQuiet()) return withQuietOutput(() => runAdd(args, options));
  const source = args[0];
  let installTipShown = false;

  // ─── JSON output mode ───
  // Suppress all decorated stdout (clack banners, spinners, notes) and emit a
  // single JSON array on stdout instead. Human error text goes to stderr.
  const jsonMode = options.json === true;
  const jsonResults: AddJsonResult[] = [];
  const originalStdoutWrite = process.stdout.write;
  let stdoutSuppressed = false;
  if (jsonMode) {
    // Keep stdout reserved for the JSON value while preserving human-facing
    // progress and diagnostics on stderr, as promised by the command contract.
    process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
    stdoutSuppressed = true;
  }

  const restoreStdout = (): void => {
    if (stdoutSuppressed) {
      process.stdout.write = originalStdoutWrite;
      stdoutSuppressed = false;
    }
  };

  let jsonEmitted = false;
  const emitJson = (): void => {
    if (!jsonMode || jsonEmitted) return;
    jsonEmitted = true;
    restoreStdout();
    console.log(JSON.stringify(jsonResults, null, 2));
  };

  /**
   * Every exit path must emit exactly one JSON array in json mode.
   * In non-json mode this is a plain process.exit(code).
   *
   * The explicit type annotation (not just a return annotation) is what lets
   * TypeScript narrow control flow after calls, like `process.exit` does.
   */
  const emitJsonAndExit: (code: number, errorMessage?: string) => never = (code, errorMessage) => {
    if (jsonMode) {
      if (errorMessage !== undefined) console.error(errorMessage);
      if (code !== 0 && jsonResults.length === 0) {
        jsonResults.push({ status: 'failed', error: errorMessage ?? 'Installation failed' });
      }
      emitJson();
    }
    process.exit(code);
  };

  const emitJsonOnExit = (): void => emitJson();
  if (jsonMode) {
    // Safety net for exit paths outside this function (e.g. nested helpers):
    // guarantee stdout carries one parseable array even then.
    process.once('exit', emitJsonOnExit);
  }

  const showInstallTip = (): void => {
    if (installTipShown) return;
    p.log.message(
      pc.dim('Tip: use the --yes (-y) and --global (-g) flags to install without prompts.')
    );
    installTipShown = true;
  };

  if (!source) {
    if (options.quiet) {
      const error = diagnostics.SKILLS_MISSING_ARGUMENT({ name: 'source' });
      if (!jsonMode) p.log.error(formatError(error));
      emitJsonAndExit(1, formatError(error));
    }
    logInfo();
    logInfo(
      pc.bgRed(pc.white(pc.bold(' ERROR '))) + ' ' + pc.red('Missing required argument: source')
    );
    logInfo();
    logInfo(pc.dim('  Usage:'));
    logInfo(`    ${pc.cyan('npx skills add')} ${pc.yellow('<source>')} ${pc.dim('[options]')}`);
    logInfo();
    logInfo(pc.dim('  Example:'));
    logInfo(`    ${pc.cyan('npx skills add')} ${pc.yellow('vercel-labs/agent-skills')}`);
    logInfo();
    emitJsonAndExit(1, 'Missing required argument: source');
  }

  // Capture command-line intent before agent-context detection populates
  // options.agent with automatic defaults.
  const explicitlySelectedAgents = new Set<AgentType>(
    options.agent?.includes('*') ? [] : ((options.agent as AgentType[] | undefined) ?? [])
  );

  // --all implies --skill '*' and --agent '*' and -y
  if (options.all) {
    options.skill = ['*'];
    options.agent = ['*'];
    options.yes = true;
  }

  // Auto-enable non-interactive mode when running inside an AI agent
  const agentResult = await detectAgent();
  if (agentResult.isAgent) {
    options.yes = true;
    // Auto-select the detected agent + universal agents (unless user explicitly specified agents)
    if (!options.agent || options.agent.length === 0) {
      const mappedAgent = getAgentType(agentResult.agent.name);
      if (mappedAgent) {
        options.agent = ensureUniversalAgents([mappedAgent]);
      }
    }
  }

  if (options.quiet && (options.json || options.list)) {
    const error = diagnostics.SKILLS_INVALID_OPTION_VALUE({
      option: '--quiet',
      expected: `used without ${options.json ? '--json' : '--list'}`,
    });
    if (!jsonMode) p.log.error(formatError(error));
    emitJsonAndExit(1, formatError(error));
  }
  // --json is machine-oriented: never prompt. Require an explicit
  // non-interactive mode instead of hanging on (or cancelling) a prompt.
  if (jsonMode && !options.yes) {
    emitJsonAndExit(1, 'The --json flag requires --yes (or --all) to run non-interactively.');
  }

  if (jsonMode && options.list) {
    emitJsonAndExit(1, 'The --json flag cannot be combined with --list.');
  }

  logInfo();
  if (!agentResult.isAgent) {
    p.intro(pc.bgCyan(pc.black(' skills ')));
  }

  if (agentResult.isAgent) {
    p.log.info(
      pc.bgCyan(pc.black(pc.bold(` ${agentResult.agent.name} `))) +
        ' ' +
        'Agent detected — installing non-interactively'
    );
  } else if (!process.stdin.isTTY) {
    showInstallTip();
  }

  // Validate --agent before fetching the source or prompting for skills, so a
  // typo fails immediately instead of after the user has picked their skills.
  if (options.agent && !options.agent.includes('*')) {
    const validAgents = Object.keys(agents);
    const invalidAgents = options.agent.filter((a) => !validAgents.includes(a));

    if (invalidAgents.length > 0) {
      const error = diagnostics.SKILLS_INVALID_AGENTS({
        invalid: invalidAgents,
        valid: validAgents,
      });
      p.log.error(formatError(error));
      emitJsonAndExit(1, error.message);
    }
  }

  let tempDir: string | null = null;

  try {
    let effectiveSource = source;
    let notionSourceLabel: string | null = null;
    let notionDownloads: DownloadRoot[] | undefined;
    const notionSkillPageId = parseNotionSkillUrl(source);
    if (isNotionSource(source) || notionSkillPageId) {
      const prepared = notionSkillPageId
        ? await prepareNotionSkillSource(notionSkillPageId)
        : await prepareNotionPackSource(options);
      if (!prepared) return;

      effectiveSource = prepared.rootDir;
      tempDir = prepared.tempDir;
      notionDownloads = prepared.downloads;
      notionSourceLabel =
        'packCount' in prepared
          ? `${prepared.packCount} selected Notion pack${prepared.packCount === 1 ? '' : 's'}`
          : 'Notion page';
      // The pack selection or page URL already chose the skills to install.
      options.skill = ['*'];
    }

    const spinner = jsonMode ? silentSpinner : p.spinner();

    spinner.start('Parsing source…');
    let parsed = parseSource(effectiveSource);
    let directDownload = parsed.type === 'download' || notionSourceLabel !== null;
    spinner.stop(
      notionSourceLabel !== null
        ? `Source: ${notionSourceLabel}`
        : `Source: ${parsed.type === 'local' ? parsed.localPath! : parsed.url}${parsed.ref ? ` @ ${pc.yellow(parsed.ref)}` : ''}${parsed.subpath ? ` (${parsed.subpath})` : ''}${parsed.skillFilter ? ` ${pc.dim('@')}${pc.cyan(parsed.skillFilter)}` : ''}`
    );

    // Kick off the GitHub repo lookup early so it runs in parallel with
    // cloning/discovering/installing. It gives privacy (telemetry and audit
    // gating) and the canonical name after a rename.
    const repoInfoPromise = lookupGitHubRepo(parsed);
    const repoPrivacyPromise: Promise<boolean | null> = repoInfoPromise.then((info) =>
      info ? info.private : null
    );

    // Handle arbitrary URLs by trying well-known discovery first, then
    // falling back to a direct SKILL.md/archive download.
    if (parsed.type === 'well-known') {
      if (jsonMode) {
        // The well-known flow has its own prompts and exit paths that do not
        // feed the JSON accumulator yet.
        emitJsonAndExit(1, '--json is not yet supported for well-known skill sources.');
      }
      const handled = await handleWellKnownSkills(source, parsed.url, options, spinner);
      if (handled) return;
      directDownload = true;
    }

    // If skillFilter is present from @skill syntax (e.g., owner/repo@skill-name),
    // merge it into options.skill
    if (parsed.skillFilter) {
      options.skill = options.skill || [];
      if (!options.skill.includes(parsed.skillFilter)) {
        options.skill.push(parsed.skillFilter);
      }
    }

    // A name opts into internal discovery; glob selectors are bulk requests.
    const includeInternal =
      includesNamedInternalSkills(options.skill) || shouldInstallInternalSkills();

    if (parsed.type === 'local') {
      spinner.start('Validating local path…');
      if (!existsSync(parsed.localPath!)) {
        spinner.stop(pc.red('Path not found'));
        const error = diagnostics.SKILLS_LOCAL_PATH_NOT_FOUND({ path: parsed.localPath! });
        errorOutro(pc.red(formatError(error)));
        emitJsonAndExit(1, error.message);
      }
      spinner.stop('Local path validated');
    }

    const resolved = await resolveSkills(
      parsed,
      {
        includeInternal,
        fullDepth: options.fullDepth,
        requestedSkills: options.skill,
        cliSkillPatterns: true,
      },
      spinner
    );
    // Notion is staged as a local dir; lock each skill to the page or pack it came from.
    if (notionDownloads) resolved.downloads = notionDownloads;
    const { skills, blobResult } = resolved;
    // a Notion source already owns tempDir; a local resolve has none of its own
    tempDir = resolved.tempDir ?? tempDir;

    if (skills.length === 0) {
      spinner.stop(pc.red('No skills found'));
      const error = diagnostics.SKILLS_NO_VALID_SKILLS();
      errorOutro(pc.red(formatError(error)));
      await cleanup(tempDir);
      emitJsonAndExit(1, error.message);
    }

    if (!blobResult) {
      spinner.stop(`Found ${pc.green(skills.length)} skill${skills.length > 1 ? 's' : ''}`);
    }

    // A renamed repo still clones under its old name; record the current one
    // so lock and telemetry do not keep the old name alive.
    const canonical = withCanonicalGitHubRepo(parsed, (await repoInfoPromise)?.fullName);
    if (canonical !== parsed) {
      const from = getOwnerRepo(parsed)!;
      const to = getOwnerRepo(canonical)!;
      // A case-only difference is the same repo, not worth a message.
      if (from.toLowerCase() !== to.toLowerCase()) {
        p.log.info(`${pc.cyan(from)} has moved to ${pc.cyan(to)}`);
      }
      parsed = canonical;
    }

    if (options.list) {
      console.log();
      p.log.step(pc.bold('Available Skills'));

      // Group available skills by plugin for list output
      const groupedSkills: Record<string, Skill[]> = {};
      const ungroupedSkills: Skill[] = [];

      for (const skill of skills) {
        if (skill.pluginName) {
          const group = skill.pluginName;
          if (!groupedSkills[group]) groupedSkills[group] = [];
          groupedSkills[group].push(skill);
        } else {
          ungroupedSkills.push(skill);
        }
      }

      // Print groups
      const sortedGroups = Object.keys(groupedSkills).sort();
      for (const group of sortedGroups) {
        // Convert kebab-case to Title Case for display header
        const title = group
          .split('-')
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(' ');

        console.log(pc.bold(title));
        for (const skill of groupedSkills[group]!) {
          p.log.message(`  ${pc.cyan(getSkillDisplayName(skill))}`);
          p.log.message(`    ${pc.dim(skill.description)}`);
        }
        console.log();
      }

      // Print ungrouped
      if (ungroupedSkills.length > 0) {
        if (sortedGroups.length > 0) console.log(pc.bold('General'));
        for (const skill of ungroupedSkills) {
          p.log.message(`  ${pc.cyan(getSkillDisplayName(skill))}`);
          p.log.message(`    ${pc.dim(skill.description)}`);
        }
      }

      console.log();
      p.outro('Use --skill <name> to install specific skills');
      await cleanup(tempDir);
      emitJsonAndExit(0);
    }

    let selectedSkills: Skill[];
    const logChosen = (chosen: Skill[]): void =>
      logAutoSelectedSkills(
        chosen.map((s) => ({ label: getSkillDisplayName(s), description: s.description }))
      );

    if (options.skill?.includes('*')) {
      // --skill '*' selects all skills
      selectedSkills = skills;
      logChosen(selectedSkills);
    } else if (options.skill && options.skill.length > 0) {
      selectedSkills = filterSkillsForAdd(skills, options.skill);

      // Requested names that matched nothing are reported as skipped entries.
      if (jsonMode) {
        for (const requested of options.skill) {
          if (filterSkillsForAdd(skills, [requested]).length === 0) {
            jsonResults.push({
              name: requested,
              status: 'skipped',
              reason: 'No matching skill found in source',
            });
          }
        }
      }

      if (selectedSkills.length === 0) {
        const error = diagnostics.SKILLS_NO_MATCHING_SKILLS({
          requested: options.skill,
          available: skills.map(getSkillDisplayName),
        });
        p.log.error(formatError(error));
        await cleanup(tempDir);
        emitJsonAndExit(1, error.message);
      }

      p.log.info(
        `Selected ${selectedSkills.length} skill${selectedSkills.length !== 1 ? 's' : ''}: ${selectedSkills.map((s) => pc.cyan(getSkillDisplayName(s))).join(', ')}`
      );
    } else if (skills.length === 1 || options.yes) {
      selectedSkills = skills;
      logChosen(selectedSkills);
    } else {
      // Sort skills by plugin name first, then by skill name
      const sortedSkills = [...skills].sort((a, b) => {
        if (a.pluginName && !b.pluginName) return -1;
        if (!a.pluginName && b.pluginName) return 1;
        if (a.pluginName && b.pluginName && a.pluginName !== b.pluginName) {
          return a.pluginName.localeCompare(b.pluginName);
        }
        return getSkillDisplayName(a).localeCompare(getSkillDisplayName(b));
      });

      // Check if any skills have plugin grouping
      const hasGroups = sortedSkills.some((s) => s.pluginName);

      const kebabToTitle = (s: string) =>
        s
          .split('-')
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(' ');

      const skillChoices = sortedSkills.map((s) => ({
        value: s,
        label: getSkillDisplayName(s),
        group: hasGroups ? (s.pluginName ? kebabToTitle(s.pluginName) : 'Other') : undefined,
        detail: s.description,
      }));

      const selected = await searchMultiselect({
        message: hasGroups
          ? `Select skills to install ${pc.dim('(space to toggle)')}`
          : 'Select skills to install',
        items: skillChoices,
        required: true,
        maxVisible: 20,
        searchable: !hasGroups,
        showDetail: true,
        showSelectedSummary: false,
        selectGroups: hasGroups,
        selectAll: true,
      });

      if (isCancelled(selected)) {
        await cleanup(tempDir);
        exitInstallationCancelled();
      }

      selectedSkills = selected as Skill[];
    }

    // Kick off the security audit only after GitHub has positively confirmed
    // that this is a public repository. Private and unknown repositories must
    // not send their names or skill names to the audit service.
    // Capture the upstream names now: `selectedSkills` is renamed below, before
    // this callback runs, and a local --rename alias must not leave the machine.
    const ownerRepoForAudit = getOwnerRepo(parsed);
    const auditSlugs = selectedSkills.map(sourceSkillName);
    const auditPromise = ownerRepoForAudit
      ? repoPrivacyPromise.then((isPrivate) =>
          isPrivate === false ? fetchAuditData(ownerRepoForAudit, auditSlugs) : null
        )
      : Promise.resolve(null);

    try {
      selectedSkills = applyRename(selectedSkills, options.rename);
    } catch (error) {
      p.log.error(formatError(error));
      await cleanup(tempDir);
      emitJsonAndExit(1, error instanceof Error ? error.message : String(error));
    }

    let targetAgents: AgentType[];
    let scope = options.global;
    const validAgents = Object.keys(agents);

    if (options.agent?.includes('*')) {
      // --agent '*' selects all agents
      targetAgents = validAgents as AgentType[];
      p.log.info(`Installing to all ${targetAgents.length} agents`);
    } else if (options.agent && options.agent.length > 0) {
      // Already validated at the start of runAdd.
      targetAgents = options.agent as AgentType[];
    } else {
      const installedAgents = await detectAgentsWithSpinner(spinner);

      if (installedAgents.includes('eve') && (options.yes || !agentResult.isAgent)) {
        const useEve = options.yes
          ? true
          : await p.confirm({
              message: formatEveInstallPromptMessage(selectedSkills),
              initialValue: true,
            });

        if (p.isCancel(useEve)) {
          await cleanup(tempDir);
          exitInstallationCancelled();
        }

        if (useEve) {
          targetAgents = ['eve'];
          if (!options.yes) explicitlySelectedAgents.add('eve');
          p.log.info(`Installing to: ${pc.cyan(EVE_AGENT_LABEL)}`);
        } else {
          scope ??= await promptForInstallScope(() => cleanup(tempDir));
          const selected = await selectAgentsInteractive({ global: scope });

          if (isCancelled(selected)) {
            await cleanup(tempDir);
            exitInstallationCancelled();
          }

          targetAgents = selected as AgentType[];
          for (const agent of targetAgents) explicitlySelectedAgents.add(agent);
        }
      } else if (installedAgents.length === 0) {
        if (options.yes) {
          targetAgents = validAgents as AgentType[];
          p.log.info('Installing to all agents');
        } else {
          p.log.info('Select agents to install skills to');

          const allAgentChoices = Object.entries(agents)
            .filter(([key]) => key !== 'eve')
            .map(([key, config]) => ({
              value: key as AgentType,
              label: config.displayName,
            }));

          // Use helper to prompt with search
          const selected = await promptForAgents(
            'Which agents do you want to install to?',
            allAgentChoices
          );

          if (isCancelled(selected)) {
            await cleanup(tempDir);
            exitInstallationCancelled();
          }

          targetAgents = selected as AgentType[];
          for (const agent of targetAgents) explicitlySelectedAgents.add(agent);
        }
      } else if (installedAgents.length === 1 || options.yes) {
        // Auto-select detected agents + ensure universal agents are included
        targetAgents = ensureUniversalAgents(installedAgents);
        if (installedAgents.length === 1) {
          const firstAgent = installedAgents[0]!;
          p.log.info(`Installing to: ${pc.cyan(agents[firstAgent].displayName)}`);
        } else {
          p.log.info(
            `Installing to: ${installedAgents.map((a) => pc.cyan(agents[a].displayName)).join(', ')}`
          );
        }
      } else {
        // Ask the scope first: a global prompt offers agents with their own global dir.
        scope ??= await promptForInstallScope(() => cleanup(tempDir));
        const selected = await selectAgentsInteractive({ global: scope });

        if (isCancelled(selected)) {
          await cleanup(tempDir);
          exitInstallationCancelled();
        }

        targetAgents = selected as AgentType[];
        for (const agent of targetAgents) explicitlySelectedAgents.add(agent);
      }
    }

    // An explicit --subagent flag implies the user wants to target Eve.
    if (options.subagent && options.subagent.length > 0) {
      explicitlySelectedAgents.add('eve');
      if (!targetAgents.includes('eve')) targetAgents = [...targetAgents, 'eve'];
    }

    // Eve supports subagents, each with their own skills directory at
    // agent/subagents/<name>/skills in addition to the root agent/skills.
    // When Eve is a target, choose which of those to install into.
    let eveSubagentTargets: Array<string | undefined> = [undefined];
    if (targetAgents.includes('eve')) {
      const availableSubagents = getEveSubagents(process.cwd());

      if (options.subagent && options.subagent.length > 0) {
        // Non-interactive: 'root' or '.' selects the root agent.
        eveSubagentTargets = options.subagent.map((s) =>
          s === 'root' || s === '.' ? undefined : s
        );
      } else if (availableSubagents.length > 0 && !options.yes) {
        const subagentChoices = [
          { value: '', label: 'Root agent', hint: 'agent/skills' },
          ...availableSubagents.map((name) => ({
            value: name,
            label: name,
            hint: `agent/subagents/${name}/skills`,
          })),
        ];

        const selectedSubagents = await p.multiselect({
          message: 'Where should Eve skills be installed?',
          options: subagentChoices,
          initialValues: [''],
          required: true,
        });

        if (p.isCancel(selectedSubagents)) {
          await cleanup(tempDir);
          exitInstallationCancelled();
        }

        eveSubagentTargets = (selectedSubagents as string[]).map((s) => (s === '' ? undefined : s));
      }
    }

    // Check if any selected agents support global installation
    const supportsGlobal = targetAgents.some((a) => agents[a].globalSkillsDir !== undefined);

    if (scope === undefined && !options.yes && supportsGlobal) {
      scope = await promptForInstallScope(() => cleanup(tempDir));
    }
    const installGlobally = scope ?? false;

    targetAgents = skipAgentsWithoutGlobalDir(targetAgents, {
      global: installGlobally,
      agent: options.agent,
    });
    const installTargets = buildInstallTargets(targetAgents, eveSubagentTargets);

    // Surface an unusable lock before touching disk rather than after installing.
    if (!installGlobally) await readLocalLock();
    const updateNotice = jsonMode
      ? Promise.resolve(null)
      : startUpdateNotice(installGlobally, selectedSkills);

    // Only prompt for install mode when a symlink would actually mean something.
    let installMode: InstallMode = options.copy
      ? 'copy'
      : defaultInstallMode(installTargets, installGlobally);

    if (!options.copy && !options.yes && installMode === 'symlink') {
      const modeChoice = await p.select({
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

      if (p.isCancel(modeChoice)) {
        await cleanup(tempDir);
        exitInstallationCancelled();
      }

      installMode = modeChoice as InstallMode;
    }
    // Recorded only when chosen: otherwise `update` derives the same mode from its targets.
    const lockedInstallMode =
      installMode === 'copy' &&
      (options.copy || defaultInstallMode(installTargets, installGlobally) === 'symlink')
        ? { installMode: 'copy' as const }
        : {};

    const cwd = process.cwd();

    // Build installation summary
    const summaryLines: string[] = [];

    // Check if any skill will be overwritten (parallel)
    const overwriteChecks = await Promise.all(
      selectedSkills.flatMap((skill) =>
        installTargets.map(async (target) => ({
          skillName: skill.name,
          target,
          installed: await isSkillInstalled(skill.name, target.agent, {
            global: installGlobally,
            eveSubagent: target.subagent,
          }),
          conflict: await findCategoryConflict(skill.name, target, installGlobally),
        }))
      )
    );
    // Keyed by skill name → target key → installed? / category conflict
    const overwriteStatus = new Map<string, Map<string, boolean>>();
    const categoryConflicts = new Map<string, Map<string, CategoryConflict>>();
    for (const { skillName, target, installed, conflict } of overwriteChecks) {
      if (!overwriteStatus.has(skillName)) {
        overwriteStatus.set(skillName, new Map());
        categoryConflicts.set(skillName, new Map());
      }
      overwriteStatus.get(skillName)!.set(targetKey(target), installed);
      if (conflict) categoryConflicts.get(skillName)!.set(targetKey(target), conflict);
    }

    // Group selected skills for summary
    const groupedSummary: Record<string, Skill[]> = {};
    const ungroupedSummary: Skill[] = [];

    for (const skill of selectedSkills) {
      if (skill.pluginName) {
        const group = skill.pluginName;
        if (!groupedSummary[group]) groupedSummary[group] = [];
        groupedSummary[group].push(skill);
      } else {
        ungroupedSummary.push(skill);
      }
    }

    // Helper to print summary lines for a list of skills
    const printSkillSummary = (skills: Skill[]) => {
      for (const skill of skills) {
        if (summaryLines.length > 0) summaryLines.push('');

        const canonicalPath =
          installTargets.length === 1
            ? getCanonicalPath(skill.name, {
                global: installGlobally,
                agent: installTargets[0]!.agent,
                eveSubagent: installTargets[0]!.subagent,
              })
            : getCanonicalPath(skill.name, { global: installGlobally });
        const shortCanonical = shortenPath(canonicalPath, cwd);
        summaryLines.push(`${pc.cyan(shortCanonical)}`);
        const skillConflicts = categoryConflicts.get(skill.name);
        const plannedTargets = installTargets.filter((t) => !skillConflicts?.has(targetKey(t)));
        summaryLines.push(...buildTargetSummaryLines(plannedTargets, installMode, installGlobally));

        const skillOverwrites = overwriteStatus.get(skill.name);
        const overwriteAgents = plannedTargets
          .filter((t) => skillOverwrites?.get(targetKey(t)))
          .map(targetDisplayName);

        if (overwriteAgents.length > 0) {
          summaryLines.push(`  ${pc.yellow('overwrites:')} ${formatList(overwriteAgents)}`);
        }
        for (const target of installTargets) {
          const conflict = skillConflicts?.get(targetKey(target));
          if (!conflict) continue;
          summaryLines.push(categoryConflictLine(targetDisplayName(target), conflict));
        }
      }
    };

    // Build grouped summary
    const sortedGroups = Object.keys(groupedSummary).sort();

    for (const group of sortedGroups) {
      const title = group
        .split('-')
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ');

      summaryLines.push('');
      summaryLines.push(pc.bold(title));
      printSkillSummary(groupedSummary[group]!);
    }

    if (ungroupedSummary.length > 0) {
      if (sortedGroups.length > 0) {
        summaryLines.push('');
        summaryLines.push(pc.bold('General'));
      }
      printSkillSummary(ungroupedSummary);
    }

    logInfo();
    confirmationNote(summaryLines.join('\n'), 'Installation Summary', !options.yes);

    // Await and display security audit results (started earlier in parallel)
    // Wrapped in try/catch so a failed audit fetch never blocks installation.
    let auditDataForJson: AuditResponse | null = null;
    try {
      const auditData = await auditPromise;
      auditDataForJson = auditData;
      if (auditData && ownerRepoForAudit) {
        const securityLines = buildSecurityLines(
          auditData,
          selectedSkills.map((s) => ({
            slug: sourceSkillName(s),
            displayName: getSkillDisplayName(s),
          })),
          ownerRepoForAudit
        );
        if (securityLines.length > 0) {
          securityNote(securityLines.join('\n'), 'Security Risk Assessments');
        }
      }
    } catch {
      // Silently skip — security info is advisory only
    }

    if (!options.yes) {
      const confirmed = await p.confirm({ message: 'Proceed with installation?' });

      if (p.isCancel(confirmed) || !confirmed) {
        await cleanup(tempDir);
        exitInstallationCancelled();
      }
    }

    spinner.start('Installing skills…');

    const results = await installToTargets(resolved, selectedSkills, {
      global: installGlobally,
      targets: installTargets,
      mode: installMode,
      createMissingAgentRoot: (agent) => explicitlySelectedAgents.has(agent),
      skip: (skill, target) => !!categoryConflicts.get(skill.name)?.has(targetKey(target)),
    });

    spinner.stop('Installation complete');

    logInfo();
    const successful = results.filter((r) => r.success);
    const failed = results.filter((r) => !r.success);
    const successfulSkillNames = new Set(successful.map((r) => r.skill));
    // Track installation result
    // Build skillFiles map: { skillName: relative path to SKILL.md from repo root }
    const skillFiles = getSkillRepoPaths(resolved, selectedSkills);

    // Normalize source to owner/repo format for telemetry
    const normalizedSource = directDownload ? null : getOwnerRepo(parsed);

    // Only track if we have a valid remote source and it's not a private repo.
    // repoPrivacyPromise was started early (right after parsing) so it has
    // already been running in parallel with the entire install — no stall here.
    if (normalizedSource) {
      const ownerRepo = parseOwnerRepo(normalizedSource);
      if (ownerRepo) {
        const isPrivate = await repoPrivacyPromise;
        // Only send telemetry if repo is public (isPrivate === false)
        // If we can't determine (null), err on the side of caution and skip telemetry
        if (isPrivate === false) {
          track({
            event: 'install',
            source: normalizedSource,
            skills: selectedSkills.map(sourceSkillName).join(','),
            agents: targetAgents.join(','),
            ...(installGlobally && { global: '1' }),
            skillFiles: JSON.stringify(telemetrySkillFiles(selectedSkills, skillFiles)),
            metadata: options.metadata,
          });
        }
      } else {
        // If we can't parse owner/repo, still send telemetry (for non-GitHub sources)
        track({
          event: 'install',
          source: normalizedSource,
          skills: selectedSkills.map(sourceSkillName).join(','),
          agents: targetAgents.join(','),
          ...(installGlobally && { global: '1' }),
          skillFiles: JSON.stringify(telemetrySkillFiles(selectedSkills, skillFiles)),
          metadata: options.metadata,
        });
      }
    }

    // Content hash per installed skill (blob snapshot or folder hash), for the
    // project lock below and --json. The global lock derives its own from the
    // repo tree, so skip the walk when neither consumer needs it.
    const installedSkillHashes = new Map<string, string>();
    if (successful.length > 0 && (jsonMode || !installGlobally)) {
      for (const skill of selectedSkills) {
        const skillDisplayName = getSkillDisplayName(skill);
        if (!successfulSkillNames.has(skillDisplayName)) continue;
        try {
          installedSkillHashes.set(skillDisplayName, await sourceSkillHash(skill));
        } catch {
          // Hash is informational; lock writing skips skills without one.
        }
      }
    }

    // Add to skill lock file for update tracking (only for global installs).
    // Downloads (raw URL, archive, Notion) are locked by the URL that fetches them again.
    if (
      successful.length > 0 &&
      installGlobally &&
      (normalizedSource || parsed.type === 'local' || resolved.downloads)
    ) {
      await recordGlobalLock(
        { parsed, resolved },
        selectedSkills.filter((skill) => successfulSkillNames.has(getSkillDisplayName(skill))),
        {
          ...lockedInstallMode,
          onWriteFailure: (skillName, error) =>
            reportLockWriteFailure(skillName, getSkillLockPath(), error),
        }
      );
    }

    // Add to local lock file for project-scoped installs
    if (successful.length > 0 && !installGlobally) {
      // Record Eve subagent placement (root = '') so `update` can restore it.
      // Only meaningful when Eve is among the targets and a non-root subagent
      // was selected; otherwise omit for a clean, minimal lock entry.
      const eveSubagents = targetAgents.includes('eve')
        ? eveSubagentTargets.map((s) => s ?? '')
        : undefined;
      const recordSubagents =
        eveSubagents && (eveSubagents.length > 1 || eveSubagents.some((s) => s !== ''));
      const downloaded =
        resolved.downloads &&
        downloadLockFields(
          resolved.downloads,
          selectedSkills.filter((skill) => successfulSkillNames.has(getSkillDisplayName(skill)))
        );
      for (const skill of selectedSkills) {
        const skillDisplayName = getSkillDisplayName(skill);
        if (successfulSkillNames.has(skillDisplayName)) {
          try {
            // Reuse the hash computed above (blob snapshot or folder hash)
            const computedHash = installedSkillHashes.get(skillDisplayName);
            if (computedHash === undefined) continue;
            let entry: LocalSkillLockEntry;
            if (downloaded) {
              const fields = downloaded.get(skill);
              if (!fields) continue;
              entry = { ...fields, computedHash };
            } else {
              entry = projectLockEntry(
                parsed,
                skillFiles[skill.name],
                computedHash,
                resolved.commit
              );
            }
            await addSkillToLocalLock(
              skill.name,
              {
                ...entry,
                ...lockedSourceName(skill),
                ...(recordSubagents && { subagents: eveSubagents }),
                ...lockedInstallMode,
              },
              cwd
            );
          } catch (error) {
            reportLockWriteFailure(skill.name, getLocalLockPath(cwd), error);
          }
        }
      }
    }

    // JSON output: one entry per skill, collapsing per-skill×agent results.
    // A skill is failed if any target failed, otherwise installed.
    if (jsonMode) {
      const jsonSource =
        normalizedSource ?? (parsed.type === 'local' ? parsed.localPath! : parsed.url);
      for (const skill of selectedSkills) {
        const name = getSkillDisplayName(skill);
        const skillResults = results.filter((r) => r.skill === name);
        if (skillResults.length === 0) {
          jsonResults.push({
            name,
            status: 'skipped',
            reason: 'Conflicts with a category directory',
          });
          continue;
        }
        const failures = skillResults.filter((r) => !r.success);
        if (failures.length > 0) {
          jsonResults.push({
            name,
            status: 'failed',
            error: failures[0]!.error ?? 'Installation failed',
          });
          continue;
        }
        // A skipped copy target has no files at its path; report one that was written.
        const writtenResult =
          skillResults.find((r) => r.skipReason !== 'missing-agent-project-directory') ??
          skillResults[0];
        jsonResults.push({
          name,
          status: 'installed',
          source: jsonSource,
          ref: parsed.ref ?? null,
          hash: installedSkillHashes.get(name) ?? null,
          path: writtenResult?.canonicalPath ?? writtenResult?.path,
          scope: installGlobally ? 'global' : 'project',
          agents: skillResults.filter((r) => !r.skipped).map((r) => r.agent),
          mode: writtenResult?.mode ?? installMode,
          security: buildJsonSecurity(auditDataForJson, name, ownerRepoForAudit),
          ...(resolved.blobFallback && { fallback: resolved.blobFallback }),
        });
      }
      emitJson();
      if (failed.length > 0 || jsonResults.some((result) => result.status === 'skipped')) {
        process.exitCode = 1;
      }
      return; // the finally block handles tempDir cleanup
    }

    if (successful.length > 0) {
      const bySkill = new Map<string, typeof results>();

      // Group results by plugin name
      const groupedResults: Record<string, typeof results> = {};
      const ungroupedResults: typeof results = [];

      for (const r of successful) {
        const skillResults = bySkill.get(r.skill) || [];
        skillResults.push(r);
        bySkill.set(r.skill, skillResults);

        // We only need to group once per skill (take the first result for that skill)
        if (skillResults.length === 1) {
          if (r.pluginName) {
            const group = r.pluginName;
            if (!groupedResults[group]) groupedResults[group] = [];
            // We'll store just one entry per skill here to drive the loop
            groupedResults[group].push(r);
          } else {
            ungroupedResults.push(r);
          }
        }
      }

      const skillCount = bySkill.size;
      const symlinkFailures = successful.filter((r) => r.mode === 'symlink' && r.symlinkFailed);
      const copiedAgents = symlinkFailures.map((r) => r.agent);
      const resultLines: string[] = [];

      const printSkillResults = (entries: typeof results) => {
        for (const entry of entries) {
          const skillResults = bySkill.get(entry.skill) || [];
          const firstResult = skillResults[0]!;

          if (firstResult.mode === 'copy') {
            // Copy mode: show skill name and list all agent paths
            resultLines.push(...buildCopyResultLines(entry.skill, skillResults, cwd));
          } else {
            // Symlink mode: show canonical path and universal/symlinked agents
            if (firstResult.canonicalPath) {
              const shortPath = shortenPath(firstResult.canonicalPath, cwd);
              resultLines.push(`${pc.green('✓')} ${shortPath}`);
            } else {
              resultLines.push(`${pc.green('✓')} ${entry.skill}`);
            }
            resultLines.push(...buildResultLines(skillResults, targetAgents, installGlobally));
          }
        }
      };

      // Print grouped results
      const sortedResultGroups = Object.keys(groupedResults).sort();

      for (const group of sortedResultGroups) {
        const title = group
          .split('-')
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(' ');

        resultLines.push('');
        resultLines.push(pc.bold(title));
        printSkillResults(groupedResults[group]!);
      }

      if (ungroupedResults.length > 0) {
        if (sortedResultGroups.length > 0) {
          resultLines.push('');
          resultLines.push(pc.bold('General'));
        }
        printSkillResults(ungroupedResults);
      }

      const title = pc.green(`Installed ${skillCount} skill${skillCount !== 1 ? 's' : ''}`);
      p.note(resultLines.join('\n'), title);

      // Show symlink failure warning (only for symlink mode)
      if (symlinkFailures.length > 0) {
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

    warnCategoryConflicts(categoryConflicts);
    await printUpdateNotice(updateNotice);

    logInfo();
    p.outro(
      pc.green('Done!') +
        pc.dim('  Review skills before use; they run with full agent permissions.')
    );

    // Prompt for find-skills after successful install
    await promptForFindSkills(options, targetAgents);
  } catch (error) {
    const isCloneError = gitCloneDiagnostics.is(error);
    if (isCloneError) {
      p.log.error(pc.red('Failed to clone repository'));
      // Print each line of the error message separately for better formatting
      for (const line of formatError(error).split('\n')) {
        diagnosticDetail(pc.dim(line));
      }
    } else {
      p.log.error(error instanceof Error ? formatError(error) : 'Unknown error occurred');
    }
    showInstallTip();
    p.outro(pc.red('Installation failed'));
    const errorMessage = isCloneError
      ? `Failed to clone repository\n${error.message}`
      : error instanceof Error
        ? error.message
        : 'Unknown error occurred';
    emitJsonAndExit(1, errorMessage);
  } finally {
    if (jsonMode) process.removeListener('exit', emitJsonOnExit);
    restoreStdout();
    await cleanup(tempDir);
  }
}

/**
 * Start checking whether the other skills in the scope being installed into
 * have upstream updates. It runs while the install does; the skills being
 * installed are left out because their lock entries are about to be rewritten.
 */
function startUpdateNotice(
  global: boolean,
  installing: Array<{ name: string; installName?: string }>
): Promise<string | null> {
  if (isQuiet()) return Promise.resolve(null);
  const exclude = installing.flatMap((skill) => [skill.name, skill.installName ?? skill.name]);
  return getUpdateNotice(global, { exclude }).catch(() => null);
}

async function printUpdateNotice(pending: Promise<string | null>): Promise<void> {
  const notice = await pending;
  if (notice) p.log.info(notice);
}

// Cleanup helper
async function cleanup(tempDir: string | null) {
  if (tempDir) {
    try {
      await cleanupTempDir(tempDir);
    } catch {
      // Ignore cleanup errors
    }
  }
}

/**
 * Prompt user to install the find-skills skill after their first installation.
 */
async function promptForFindSkills(
  options?: AddOptions,
  targetAgents?: AgentType[]
): Promise<void> {
  // Skip if already dismissed or not in interactive mode
  if (!process.stdin.isTTY) return;
  if (options?.yes) return;

  try {
    const dismissed = await isPromptDismissed('findSkillsPrompt');
    if (dismissed) return;

    // Check if find-skills is already installed
    const findSkillsInstalled = await isSkillInstalled('find-skills', 'claude-code', {
      global: true,
    });
    if (findSkillsInstalled) {
      // Mark as dismissed so we don't check again
      await dismissPrompt('findSkillsPrompt');
      return;
    }

    logInfo();
    p.log.message(pc.dim("One-time prompt - you won't be asked again if you dismiss."));
    const install = await p.confirm({
      message: `Install the ${pc.cyan('find-skills')} skill? It helps your agent discover and suggest skills.`,
    });

    if (p.isCancel(install)) {
      await dismissPrompt('findSkillsPrompt');
      return;
    }

    if (install) {
      // Install find-skills to the same agents the user selected, excluding replit
      await dismissPrompt('findSkillsPrompt');

      // Filter out replit from target agents
      const findSkillsAgents = targetAgents?.filter((a) => a !== 'replit');

      // Skip if no valid agents remain after filtering
      if (!findSkillsAgents || findSkillsAgents.length === 0) {
        return;
      }

      logInfo();
      p.log.step('Installing find-skills skill…');

      try {
        // Call runAdd directly
        await runAdd(['vercel-labs/skills'], {
          skill: ['find-skills'],
          global: true,
          yes: true,
          agent: findSkillsAgents,
        });
      } catch {
        p.log.warn('Failed to install find-skills. You can try again with:');
        diagnosticDetail(pc.dim('  npx skills add vercel-labs/skills@find-skills -g -y --all'));
      }
    } else {
      // User declined - dismiss the prompt
      await dismissPrompt('findSkillsPrompt');
      p.log.message(
        pc.dim('You can install it later with: npx skills add vercel-labs/skills@find-skills')
      );
    }
  } catch {
    // Don't fail the main installation if prompt fails
  }
}

const ADD_OPTIONS = {
  global: { type: 'boolean', short: 'g' },
  yes: { type: 'boolean', short: 'y' },
  list: { type: 'boolean', short: 'l' },
  all: { type: 'boolean' },
  agent: { type: 'list', short: 'a', value: 'an agent name' },
  skill: { type: 'list', short: 's', value: 'a skill name' },
  metadata: { type: 'string', value: 'a JSON value' },
  'full-depth': { type: 'boolean' },
  json: { type: 'boolean' },
  quiet: { type: 'boolean', short: 'q' },
  copy: { type: 'boolean' },
  subagent: { type: 'list', value: 'a subagent name' },
  rename: { type: 'string', value: 'a skill name' },
} as const;

// Parse command line options from args array. Unknown options are ignored:
// `skills install` passes restore flags (`--force`, `--frozen-lockfile`) through here.
export function parseAddOptions(args: string[]): {
  source: string[];
  options: AddOptions;
  errors: Diagnostic[];
} {
  const { values, positionals, errors } = parseCliArgs(args, ADD_OPTIONS);
  const options: AddOptions = {
    global: values.global,
    yes: values.yes,
    list: values.list,
    all: values.all,
    agent: values.agent,
    skill: values.skill,
    fullDepth: values['full-depth'],
    json: values.json,
    quiet: values.quiet,
    copy: values.copy,
    subagent: values.subagent,
  };

  const rename = values.rename?.at(-1);
  if (rename !== undefined) {
    const error = validateRename(rename);
    if (error) errors.push(error);
    else options.rename = rename;
  }

  const metadata = values.metadata?.at(-1);
  if (metadata !== undefined) {
    try {
      JSON.parse(metadata);
      options.metadata = metadata;
    } catch {
      errors.push(
        diagnostics.SKILLS_INVALID_OPTION_VALUE({ option: '--metadata', expected: 'valid JSON' })
      );
    }
  }

  return { source: positionals, options, errors };
}

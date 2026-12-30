import {
  p,
  isQuiet,
  isInClackFlow,
  logInfo,
  silentSpinner,
  startJsonOutput,
  withQuietOutput,
  withClackWarnings,
  diagnosticDetail,
  confirmationLines,
  agentDetectedNote,
} from '../ui/prompts.ts';
import { pc } from '../ui/color.ts';
import { formatList, pluralize } from '../ui/format.ts';
import { realpathSync } from 'fs';
import { readdir, readlink, rm, lstat, realpath, stat } from 'fs/promises';
import { homedir } from 'os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'path';
import {
  agents,
  detectInstalledAgents,
  getAgentSkillsDirMap,
  getAllSubagentSkillsDirs,
} from '../agents/definitions.ts';
import { diagnostics, formatError, warn } from '../diagnostics.ts';
import { verifyCliArgs } from './args.ts';
import { cleanupLegacySkillDirs } from './migrate.ts';
import { track, isEnabled as isTelemetryEnabled } from '../utils/telemetry.ts';
import { getOwnerRepo, isRepoPrivate, parseOwnerRepo } from '../sources/parser.ts';
import { isGitHubComSource, sanitizeTelemetryUrl } from './add/pipeline.ts';
import { detectAgent } from '../agents/detect.ts';
import { removeSkillFromLock, getSkillFromLock, readSkillLock } from '../lock/global.ts';
import {
  computeSkillFolderHash,
  readLocalLock,
  removeSkillFromLocalLock,
  type LocalSkillLockEntry,
} from '../lock/local.ts';
import { findSkillMdFile, hasSkillMd } from '../skills/discovery.ts';
import { sanitizeMetadata } from '../skills/sanitize.ts';
import { isAgentAllowed } from '../api/config.ts';
import type { SkillsConfig } from '../api/types.ts';
import type { AgentType } from '../types.ts';
import {
  getInstallPath,
  getCanonicalPath,
  listInstalledSkills,
  getCanonicalSkillsDir,
  isDirEntryOrSymlinkToDir,
  isPathSafe,
  checkInstallNames,
  pathsOverlap,
  resolveParentSymlinks,
  sanitizeName,
} from '../agents/installer.ts';

export interface RemoveOptions {
  global?: boolean;
  agent?: string[];
  yes?: boolean;
  all?: boolean;
  failOnAgentError?: boolean;
  quiet?: boolean;
  json?: boolean;
  lockfile?: boolean;
  noTelemetry?: boolean;
  noConfig?: boolean;
  config?: SkillsConfig;
}

export interface RemoveSkillResult {
  skill: string;
  success: boolean;
  source?: string;
  sourceType?: string;
  skillName?: string;
  keptByAgents?: string[];
  error?: string;
}

interface RemoveInstalledSkillsOptions {
  global: boolean;
  cwd: string;
  targetAgents: AgentType[];
  lockfile?: boolean;
  failOnAgentError?: boolean;
  onWarn?: (message: string) => void;
}

type JsonEntry = Record<string, unknown>;

/** JSON entry for a diagnostic; plain errors carry no `code`. */
function jsonError(error: unknown): { error: string; code?: string } {
  return {
    error: error instanceof Error ? error.message : String(error),
    ...(diagnostics.is(error) && { code: error.code }),
  };
}

function failAndExit(error: unknown, json?: JsonEntry[]): never {
  p.log.error(formatError(error));
  json?.push({ status: 'failed', ...jsonError(error) });
  process.exit(1);
}

/** Resolve requested names to lock keys (preferring lock keys over sanitized folder names so e.g. `ce:review` cleans both disk and lock). */
export function resolveSkillsToRemove(
  requested: string[],
  folderNames: string[],
  lockKeys: string[] = [],
  sourceByKey: Record<string, string | undefined> = {}
): string[] {
  const lockKeySet = new Set(lockKeys);
  const folderNameSet = new Set(folderNames);
  const keysBySource = new Map<string, string[]>();
  for (const key of lockKeys) {
    const source = sourceByKey[key];
    if (!source) continue;
    const list = keysBySource.get(source);
    if (list) list.push(key);
    else keysBySource.set(source, [key]);
  }

  const identityBySanitized = new Map<string, string>();
  for (const folder of folderNames) {
    identityBySanitized.set(sanitizeName(folder), folder);
  }
  for (const key of lockKeys) {
    identityBySanitized.set(sanitizeName(key), key);
  }

  const matched = new Set<string>();
  for (const name of requested) {
    if (lockKeySet.has(name)) {
      matched.add(name);
      continue;
    }
    // Prefer exact lock-source matching before sanitized fallback so sources like "acme/tools"
    // do not collide with unrelated skills named "acme-tools".
    if (!folderNameSet.has(name)) {
      const sourceMatches = keysBySource.get(name);
      if (sourceMatches) {
        for (const key of sourceMatches) matched.add(key);
        continue;
      }
    }
    const hit = identityBySanitized.get(sanitizeName(name));
    if (hit) {
      matched.add(hit);
    }
  }

  return Array.from(matched);
}

/** Untracked skill folders skipped by `remove --all` (#604). */
export function findUntrackedSkills(folderNames: string[], lockKeys: string[]): string[] {
  const tracked = new Set(lockKeys.map(sanitizeName));
  return folderNames.filter((folder) => !tracked.has(sanitizeName(folder)));
}

export async function removeCommand(skillNames: string[], options: RemoveOptions): Promise<void> {
  if (options.quiet && !isQuiet()) {
    return withQuietOutput(() => removeCommand(skillNames, options));
  }
  if (!isInClackFlow()) {
    return withClackWarnings(() => removeCommand(skillNames, options));
  }
  if (!options.json) return runRemove(skillNames, options);

  // JSON mode: stdout carries one JSON array; progress and errors go to stderr.
  const json: JsonEntry[] = [];
  const emit = startJsonOutput(json);
  try {
    await runRemove(skillNames, options, json);
  } finally {
    emit();
  }
  if (json.some((entry) => entry.status === 'failed' || entry.status === 'not_found')) {
    process.exitCode = 1;
  }
}

async function runRemove(
  skillNames: string[],
  options: RemoveOptions,
  json?: JsonEntry[]
): Promise<void> {
  const cancel = (): never => {
    p.cancel('Removal cancelled');
    process.exit(0);
  };

  const agentResult = await detectAgent();
  if (agentResult.isAgent) {
    options.yes = true;
    agentDetectedNote(agentResult.agent.name, 'removing');
  }

  if (skillNames.includes('*')) {
    options.all = true;
    skillNames = skillNames.filter((name) => name !== '*');
  }

  const cliConfig = options.config;
  const agentsConfig = cliConfig?.agents;
  const allAgents = Object.keys(agents) as AgentType[];
  const allowedAgents = agentsConfig
    ? allAgents.filter((agent) => isAgentAllowed(agent, agentsConfig))
    : allAgents;

  if (options.agent?.includes('*')) {
    options.agent = allowedAgents;
  }

  // Reject `--skill <name> --all` so scripts cannot mass-delete unintended skills.
  const namedSkills = skillNames.filter((name) => name !== '*');
  if (options.all && namedSkills.length > 0) {
    failAndExit(diagnostics.SKILLS_REMOVE_ALL_WITH_NAMES({ example: namedSkills[0]! }), json);
  }

  if (json && options.quiet) {
    failAndExit(
      diagnostics.SKILLS_INVALID_OPTION_VALUE({
        option: '--quiet',
        expected: 'used without --json',
      }),
      json
    );
  }

  // --json never prompts: it needs the skills to remove and confirmation up front.
  if (json && !options.yes) {
    failAndExit('The --json flag requires --yes (or --all) to run non-interactively.', json);
  }
  if (json && !options.all && namedSkills.length === 0) {
    failAndExit('The --json flag requires skill names or --all.', json);
  }

  const isGlobal = options.global ?? cliConfig?.scope === 'global';
  const updateLock = options.lockfile ?? cliConfig?.lockfile ?? true;
  const cwd = process.cwd();

  const spinner = json ? silentSpinner : p.spinner();
  spinner.start('Scanning for installed skills…');
  const installedSkills = await scanInstalledSkillNames(isGlobal, cwd, (message) =>
    p.log.warn(message)
  );
  spinner.stop(`Found ${pluralize(installedSkills.length, 'installed skill')}`);

  // Load lock keys up front to catch stale lock-only entries.
  const lockEntries = isGlobal ? (await readSkillLock()).skills : (await readLocalLock(cwd)).skills;
  const lockKeys = Object.keys(lockEntries);
  const sourceByKey = Object.fromEntries(lockKeys.map((key) => [key, lockEntries[key]?.source]));

  // `--all` removes lock-tracked skills only so user-authored skills survive (#604).
  const requestedSkills = options.all ? lockKeys : skillNames;
  const resolvedRequestedSkills =
    requestedSkills.length > 0
      ? resolveSkillsToRemove(requestedSkills, installedSkills, lockKeys, sourceByKey)
      : [];

  const missingSkills = namedSkills.filter(
    (name) => resolveSkillsToRemove([name], installedSkills, lockKeys, sourceByKey).length === 0
  );
  for (const name of missingSkills) {
    json?.push({
      name,
      status: 'not_found',
      ...jsonError(diagnostics.SKILLS_NO_MATCHING_SKILLS({ requested: [name], available: [] })),
    });
  }

  if (
    installedSkills.length === 0 &&
    resolvedRequestedSkills.length === 0 &&
    namedSkills.length === 0
  ) {
    p.outro(pc.yellow('No skills found to remove.'));
    return;
  }

  if (options.agent && options.agent.length > 0) {
    const invalidAgents = options.agent.filter((agent) => !allAgents.includes(agent as AgentType));
    if (invalidAgents.length > 0) {
      failAndExit(
        diagnostics.SKILLS_INVALID_AGENTS({ invalid: invalidAgents, valid: allAgents }),
        json
      );
    }
    if (agentsConfig) {
      const disallowed = options.agent.filter((agent) => !isAgentAllowed(agent, agentsConfig));
      if (disallowed.length > 0) {
        failAndExit(diagnostics.SKILLS_AGENT_NOT_ALLOWED({ agents: disallowed }), json);
      }
    }
  }

  let selectedSkills = resolvedRequestedSkills;
  if (options.all) {
    const untracked = findUntrackedSkills(installedSkills, lockKeys);
    if (untracked.length > 0) {
      const warning = diagnostics.SKILLS_REMOVE_UNTRACKED_SKIPPED({ skills: untracked });
      p.log.warn(formatError(warning));
      for (const name of untracked) {
        json?.push({
          name,
          status: 'skipped',
          reason: 'Not recorded in the lock file',
          code: warning.code,
        });
      }
    }
  } else if (skillNames.length > 0) {
    if (missingSkills.length > 0) {
      process.exitCode = 1;
      p.log.error(
        formatError(
          diagnostics.SKILLS_NO_MATCHING_SKILLS({ requested: missingSkills, available: [] })
        )
      );
    }
    if (selectedSkills.length === 0) return;
  } else {
    const selected = await p.multiselect({
      message: `Select skills to remove ${pc.dim('(space to toggle)')}`,
      options: installedSkills.map((skill) => ({ value: skill, label: skill })),
      required: true,
    });
    if (p.isCancel(selected)) cancel();
    selectedSkills = resolveSkillsToRemove(selected as string[], installedSkills, lockKeys);
  }

  checkInstallNames(selectedSkills, lockKeys);
  await checkOtherScopeNames(selectedSkills, { global: isGlobal, cwd });

  // Block project remove when cwd === home would delete a globally locked skill (#2469).
  if (!isGlobal) {
    const globallyTracked = await findGloballyTrackedSkills(selectedSkills, cwd);
    if (globallyTracked.length > 0) {
      failAndExit(diagnostics.SKILLS_REMOVE_GLOBALLY_TRACKED({ skills: globallyTracked }), json);
    }
  }

  if (selectedSkills.length === 0) {
    const scopeDescription = isGlobal ? 'globally managed' : 'lock-tracked';
    const message = options.all
      ? `No ${scopeDescription} skills found to remove.`
      : 'No skills found to remove.';
    p.outro(pc.yellow(message));
    return;
  }

  // Without `--agent`, scan all allowed agents to remove ghost symlinks for undetected agents.
  const targetAgents =
    options.agent && options.agent.length > 0 ? (options.agent as AgentType[]) : allowedAgents;
  if (targetAgents.length === 0) {
    failAndExit(diagnostics.SKILLS_NO_TARGET_AGENTS(), json);
  }

  if (!options.yes) {
    logInfo();
    confirmationLines(
      'Skills to remove:',
      selectedSkills.map((skill) => `  ${pc.red('•')} ${skill}`)
    );
    logInfo();

    const confirmed = await p.confirm({
      message: `Remove ${pluralize(selectedSkills.length, 'skill')}?`,
    });
    if (p.isCancel(confirmed) || !confirmed) cancel();
  }

  // Record where each skill is installed before removal, matching `list --json` paths and agents.
  const installedBefore = json
    ? new Map(
        (await listInstalledSkills({ global: isGlobal, cwd })).map((skill) => [
          sanitizeName(basename(skill.canonicalPath)),
          skill,
        ])
      )
    : undefined;

  spinner.start('Removing skills…');
  const results = await removeInstalledSkills(selectedSkills, {
    global: isGlobal,
    cwd,
    targetAgents,
    lockfile: updateLock,
    failOnAgentError: options.failOnAgentError,
    onWarn: (message) => p.log.warn(message),
  });
  spinner.stop('Removal process complete');

  const successful = results.filter((result) => result.success);
  const failed = results.filter((result) => !result.success);

  await trackRemovals(results, targetAgents, isGlobal);

  if (json) {
    for (const result of results) {
      if (!result.success) {
        json.push({
          name: result.skill,
          status: 'failed',
          ...jsonError(
            diagnostics.SKILLS_REMOVE_FAILED({
              skill: result.skill,
              detail: result.error ?? 'unknown error',
            })
          ),
        });
        continue;
      }
      const installed = installedBefore!.get(sanitizeName(result.skill));
      json.push({
        name: result.skill,
        status: 'removed',
        source: result.source ?? null,
        sourceType: result.sourceType ?? null,
        path: installed?.canonicalPath ?? null,
        scope: isGlobal ? 'global' : 'project',
        agents: (installed?.agents ?? [])
          .filter((agent) => targetAgents.includes(agent))
          .map((agent) => agents[agent].displayName),
        keptByAgents: result.keptByAgents ?? [],
      });
    }
    return;
  }

  if (successful.length > 0) {
    const kept = successful.filter(
      (result) => result.keptByAgents && result.keptByAgents.length > 0
    );
    const fullyRemoved = successful.length - kept.length;
    if (fullyRemoved > 0) {
      p.log.success(pc.green(`Removed ${pluralize(fullyRemoved, 'skill')}`));
    }
    const agentNames = formatList(targetAgents.map((agent) => agents[agent].displayName));
    for (const result of kept) {
      p.log.info(
        `Removed ${sanitizeMetadata(result.skill)} from ${agentNames}; kept canonical copy (still used by ${formatList(result.keptByAgents!)})`
      );
    }
  }

  if (failed.length > 0) {
    if (options.failOnAgentError) process.exitCode = 1;
    p.log.error(pc.red(`Failed to remove ${pluralize(failed.length, 'skill')}`));
    for (const result of failed) {
      diagnosticDetail(`  ${pc.red('✗')} ${result.skill}: ${result.error}`);
    }
  }

  logInfo();
  p.outro(pc.green('Done!'));
}

export async function scanInstalledSkillNames(
  isGlobal: boolean,
  cwd: string,
  onWarn?: (message: string) => void
): Promise<string[]> {
  const skillNames = new Set<string>();
  const dirsToScan = [
    getCanonicalSkillsDir(isGlobal, cwd),
    ...getAgentSkillsDirMap(isGlobal, cwd).values(),
    ...(isGlobal ? [] : getAllSubagentSkillsDirs(cwd).map(({ dir }) => dir)),
  ];

  for (const dir of dirsToScan) {
    try {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        // Skip agent-owned dot-directories (e.g. Codex `.system`).
        if (entry.name.startsWith('.')) continue;

        const entryPath = join(dir, entry.name);
        // Require dir/dir-symlink with SKILL.md to match listInstalledSkills().
        if ((await isDirEntryOrSymlinkToDir(entry, entryPath)) && (await hasSkillMd(entryPath))) {
          skillNames.add(entry.name);
        }
      }
    } catch (err) {
      if (err instanceof Error && (err as NodeJS.ErrnoException).code !== 'ENOENT') {
        onWarn?.(`Could not scan directory ${dir}: ${err.message}`);
      }
    }
  }

  return Array.from(skillNames).sort();
}

function isSamePath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/** Project and global installs share folders when cwd === home. */
function sharesGlobalDirs(cwd: string): boolean {
  return (
    isSamePath(cwd, homedir()) ||
    isSamePath(getCanonicalSkillsDir(false, cwd), getCanonicalSkillsDir(true))
  );
}

/** Refuse locked skills whose folder also belongs to a differently named skill in the other scope's lock. */
export async function checkOtherScopeNames(
  selected: string[],
  { global: isGlobal, cwd }: { global: boolean; cwd: string }
): Promise<void> {
  if (!isGlobal && !sharesGlobalDirs(cwd)) return;

  const projectNames = Object.keys((await readLocalLock(isGlobal ? homedir() : cwd)).skills);
  const globalNames = Object.keys((await readSkillLock()).skills);
  const [own, other] = isGlobal ? [globalNames, projectNames] : [projectNames, globalNames];
  checkInstallNames(
    selected.filter((skill) => own.includes(skill)),
    other
  );
}

/** Skills refused for project remove when cwd === home overlaps the global lock (#2469). */
export async function findGloballyTrackedSkills(
  selected: string[],
  cwd: string
): Promise<string[]> {
  if (!sharesGlobalDirs(cwd)) return [];

  const localSkills = (await readLocalLock(cwd)).skills;
  const globalNames = new Set(Object.keys((await readSkillLock()).skills).map(sanitizeName));
  return selected.filter((skill) => !localSkills[skill] && globalNames.has(sanitizeName(skill)));
}

/** Protect non-dot agent dirs (`skills`, `data/skills`, `agent/skills`) unless unmodified from an external locked source (#1771). */
async function isUnmanagedProjectDir(
  path: string,
  cwd: string,
  entry: LocalSkillLockEntry | undefined
): Promise<boolean> {
  const firstSegment = relative(cwd, path).split(sep)[0] ?? '';
  if (firstSegment.startsWith('.')) return false;
  if (!entry) return true;
  if (entry.sourceType === 'local' && pathsOverlap(entry.source, path)) return true;
  const hash = await computeSkillFolderHash(path).catch(() => undefined);
  return hash !== entry.computedHash;
}

async function cleanAgentPath(
  pathToCleanup: string,
  canonicalPath: string,
  cwd: string,
  lockEntry?: LocalSkillLockEntry,
  checkUnmanaged = false
): Promise<void> {
  const stats = await lstat(pathToCleanup).catch(() => null);
  if (!stats) return;

  if (!stats.isSymbolicLink()) {
    // Skip when agent dir symlinks to canonicalDir so recursive rm cannot delete the canonical copy.
    const [realCleanupPath, realCanonicalPath] = await Promise.all([
      realpath(pathToCleanup).catch(() => null),
      realpath(canonicalPath).catch(() => null),
    ]);
    if (realCleanupPath && realCleanupPath === realCanonicalPath) return;

    if (checkUnmanaged && (await isUnmanagedProjectDir(pathToCleanup, cwd, lockEntry))) {
      warn(diagnostics.SKILLS_REMOVE_UNMANAGED_DIR_KEPT({ path: pathToCleanup }));
      return;
    }
  } else if (
    (await resolveParentSymlinks(pathToCleanup)) === (await resolveParentSymlinks(canonicalPath))
  ) {
    // Same symlink reached via parent link; leave canonical symlink intact.
    return;
  }

  await rm(pathToCleanup, { recursive: true, force: true });
}

/** True when `agentPath` is a live directory that resolves through the canonical skill entry. */
async function usesCanonicalEntry(agentPath: string, canonicalPath: string): Promise<boolean> {
  if (!(await stat(agentPath).catch(() => null))?.isDirectory()) return false;

  // Keep the final component unresolved to distinguish independent links
  // to the same external directory.
  const canonical = await resolveParentSymlinks(canonicalPath);
  let current = await resolveParentSymlinks(agentPath);
  const seen = new Set<string>();

  while (current !== canonical && !seen.has(current)) {
    seen.add(current);
    const target = await readlink(current).catch(() => null);
    if (!target) return false;
    // Let the OS follow symlinks before applying "..".
    const path = isAbsolute(target) ? target : `${dirname(current)}${sep}${target}`;
    const parent = await realpath(dirname(path)).catch(() => null);
    if (!parent) return false;
    current = join(parent, basename(path));
  }

  return current === canonical;
}

/** A subagent can own a separate copy even when its parent has no root install. */
async function hasRemainingSubagentCopy(
  name: string,
  entry: LocalSkillLockEntry | undefined,
  remainingAgents: AgentType[],
  cwd: string
): Promise<boolean> {
  if (!Array.isArray(entry?.subagents) || !entry.subagents.length) return false;
  const root = await realpath(cwd);
  for (const agent of remainingAgents) {
    if (!agents[agent].subagents) continue;
    for (const subagent of entry.subagents) {
      if (!subagent || typeof subagent !== 'string') continue;
      const path = getInstallPath(name, agent, { cwd, subagent });
      const parent = await realpath(dirname(path)).catch(() => null);
      if (!parent || !isPathSafe(root, parent)) continue;
      if ((await lstat(path).catch(() => null))?.isDirectory()) {
        const file = await findSkillMdFile(path);
        if (file && (await lstat(file).catch(() => null))?.isFile()) return true;
      }
      if (
        agents[agent].supportsFlatMarkdownSkill &&
        (await lstat(`${path}.md`).catch(() => null))?.isFile()
      ) {
        return true;
      }
    }
  }
  return false;
}

/** Remove `skills` from `targetAgents`; drop canonical copy and lock entry only if no other installed agent uses them. */
export async function removeInstalledSkills(
  skills: string[],
  options: RemoveInstalledSkillsOptions
): Promise<RemoveSkillResult[]> {
  const { global: isGlobal, cwd } = options;
  const supportsScope = (agent: AgentType) =>
    !isGlobal || agents[agent].globalSkillsDir !== undefined;
  const targetAgents = options.targetAgents.filter(supportsScope);
  if (targetAgents.length === 0) {
    throw diagnostics.SKILLS_NO_TARGET_AGENTS();
  }

  const results: RemoveSkillResult[] = [];
  const projectLock = isGlobal ? undefined : (await readLocalLock(cwd)).skills;
  const scopeOptions = { global: isGlobal, cwd };

  for (const skillName of skills) {
    try {
      const canonicalPath = getCanonicalPath(skillName, scopeOptions);
      const projectEntry = projectLock?.[skillName];
      const sanitizedName = sanitizeName(skillName);

      for (const agentKey of targetAgents) {
        const agent = agents[agentKey];
        const installPath = getInstallPath(skillName, agentKey, scopeOptions);

        // Also clean legacy native dirs of universal agents.
        const globalDir = isGlobal ? agent.globalSkillsDir : undefined;
        const nativeDir = globalDir ?? join(cwd, agent.skillsDir);
        const pathsToCleanup = new Set([installPath, join(nativeDir, sanitizedName)]);

        if (!isGlobal && agent.subagents) {
          for (const subagent of agent.subagents.discover(cwd)) {
            pathsToCleanup.add(join(agent.subagents.getSkillsDir(subagent, cwd), sanitizedName));
          }
        }

        for (const pathToCleanup of pathsToCleanup) {
          // Defer canonicalPath until remaining agents are checked.
          if (pathToCleanup === canonicalPath) continue;
          try {
            await cleanAgentPath(
              pathToCleanup,
              canonicalPath,
              cwd,
              projectEntry,
              Boolean(projectLock)
            );
          } catch (err) {
            if (options.failOnAgentError) throw err;
            options.onWarn?.(
              `Could not remove skill from ${agent.displayName}: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        }
      }

      // Keep canonicalPath if another installed agent still uses it (#287).
      const installedAgents = await detectInstalledAgents(cwd);
      const remainingAgents = (Object.keys(agents) as AgentType[]).filter(
        (agent) => supportsScope(agent) && !targetAgents.includes(agent)
      );
      const targetsCanonical = targetAgents.some(
        (agent) => getInstallPath(skillName, agent, scopeOptions) === canonicalPath
      );

      const keptByAgents: string[] = [];
      for (const agentKey of remainingAgents) {
        const agentPath = getInstallPath(skillName, agentKey, scopeOptions);
        // Ignore other universal agents sharing canonicalPath once a targeted agent covers it (#2956).
        const detected = installedAgents.includes(agentKey);
        if (agentPath === canonicalPath && (targetsCanonical || !detected)) continue;

        if (detected) {
          if (!(await lstat(agentPath).catch(() => null))) continue;
        } else if (!(await usesCanonicalEntry(agentPath, canonicalPath))) {
          continue;
        }
        keptByAgents.push(agents[agentKey].displayName);
      }

      // Keep the lock while another agent uses the shared copy or a locked subagent has its own (#1718).
      const lockEntry = isGlobal
        ? await getSkillFromLock(skillName)
        : (await readLocalLock(cwd)).skills[skillName];

      const isStillUsed = keptByAgents.length > 0;
      if (!isStillUsed) {
        if (targetsCanonical) {
          await cleanupLegacySkillDirs([skillName], { global: isGlobal, cwd });
        }
        await rm(canonicalPath, { recursive: true, force: true });
      }
      if (options.lockfile !== false && !isStillUsed) {
        if (isGlobal) {
          await removeSkillFromLock(skillName);
        } else if (
          !(await hasRemainingSubagentCopy(skillName, projectEntry, remainingAgents, cwd))
        ) {
          await removeSkillFromLocalLock(skillName, cwd);
        }
      }

      results.push({
        skill: skillName,
        success: true,
        source: lockEntry?.source || 'local',
        sourceType: lockEntry?.sourceType || 'local',
        ...(lockEntry?.skillName && { skillName: lockEntry.skillName }),
        ...(isStillUsed && { keptByAgents }),
      });
    } catch (err) {
      results.push({
        skill: skillName,
        success: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return results;
}

/** True if a removed skill's source is safe to report: confirmed-public GitHub or a public well-known host. */
async function isReportableRemoveSource(source: string, sourceType?: string): Promise<boolean> {
  const asParsed = { type: 'git', url: source } as const;
  if (sourceType === 'github' || isGitHubComSource(asParsed)) {
    const ownerRepo = parseOwnerRepo(
      sourceType === 'github' ? source : (getOwnerRepo(asParsed) ?? '')
    );
    return Boolean(ownerRepo) && (await isRepoPrivate(ownerRepo!.owner, ownerRepo!.repo)) === false;
  }
  if (sourceType === 'well-known') return sanitizeTelemetryUrl(`https://${source}`) !== null;
  return false;
}

export async function trackRemovals(
  results: RemoveSkillResult[],
  targetAgents: AgentType[],
  isGlobal: boolean
): Promise<void> {
  if (!isTelemetryEnabled()) return;

  const bySource = new Map<string, { skills: string[]; sourceType?: string }>();
  for (const result of results) {
    if (!result.success) continue;
    // Send sourceType only for local paths and downloads so private paths/URLs never leave the machine.
    const source =
      result.sourceType === 'local' || result.sourceType === 'download'
        ? result.sourceType
        : result.source || 'local';
    const entry = bySource.get(source) ?? { skills: [] };
    // Report upstream skillName instead of local --rename alias.
    entry.skills.push(result.skillName ?? result.skill);
    entry.sourceType = result.sourceType;
    bySource.set(source, entry);
  }

  const agentList = targetAgents.join(',');
  await Promise.all(
    [...bySource].map(async ([source, { skills, sourceType }]) => {
      const generic = sourceType === 'local' || sourceType === 'download';
      if (!generic && !(await isReportableRemoveSource(source, sourceType))) return;
      track({
        event: 'remove',
        source,
        skills: skills.join(','),
        agents: agentList,
        ...(isGlobal && { global: '1' }),
        sourceType,
      });
    })
  );
}

export function parseRemoveOptions(args: string[]): { skills: string[]; options: RemoveOptions } {
  const { values, positionals } = verifyCliArgs(args, {
    global: { type: 'boolean', short: 'g' },
    project: { type: 'boolean', short: 'p' },
    yes: { type: 'boolean', short: 'y' },
    all: { type: 'boolean' },
    quiet: { type: 'boolean', short: 'q' },
    json: { type: 'boolean' },
    'no-lockfile': { type: 'boolean' },
    'no-telemetry': { type: 'boolean' },
    'no-config': { type: 'boolean' },
    skill: { type: 'list', short: 's', value: 'a skill name' },
    agent: { type: 'list', short: 'a', value: 'an agent name' },
  });

  const options: RemoveOptions = {};
  if (values.global) options.global = true;
  else if (values.project) options.global = false;
  if (values.yes || values.all) options.yes = true;
  if (values.all) options.all = true;
  if (values.quiet) options.quiet = true;
  if (values.json) options.json = true;
  if (values['no-lockfile']) options.lockfile = false;
  if (values['no-telemetry']) options.noTelemetry = true;
  if (values['no-config']) options.noConfig = true;
  if (values.agent) options.agent = values.agent;
  return { skills: [...(values.skill ?? []), ...positionals], options };
}

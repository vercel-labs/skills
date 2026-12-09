import {
  p,
  isQuiet,
  logInfo,
  withQuietOutput,
  diagnosticDetail,
  confirmationLines,
  agentDetectedNote,
} from '../ui/prompts.ts';
import { pc } from '../ui/color.ts';
import { realpathSync } from 'fs';
import { readdir, rm, lstat, realpath } from 'fs/promises';
import { join, relative, sep } from 'path';
import { agents, detectInstalledAgents, getEveSubagents } from '../agents/definitions.ts';
import { diagnostics, formatError, warn } from '../diagnostics.ts';
import { verifyCliArgs } from './args.ts';
import { track } from '../utils/telemetry.ts';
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
import { hasSkillMd } from '../skills/discovery.ts';
import { sanitizeMetadata } from '../skills/sanitize.ts';
import { isAgentAllowed } from '../api/config.ts';
import type { SkillsConfig } from '../api/types.ts';
import type { AgentType } from '../types.ts';
import {
  getInstallPath,
  getCanonicalPath,
  getCanonicalSkillsDir,
  getEveSubagentSkillsDir,
  isDirEntryOrSymlinkToDir,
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
  /** Name of the skill in its source, when it was installed with `--rename`. */
  skillName?: string;
  /** Display names of remaining installed agents that still use the canonical copy. */
  keptByAgents?: string[];
  error?: string;
}

interface RemoveInstalledSkillsOptions {
  global: boolean;
  cwd: string;
  targetAgents: AgentType[];
  /** Update the lock file; defaults to true. */
  lockfile?: boolean;
  /** Keep the canonical copy and lock entry if an agent path cannot be removed. */
  failOnAgentError?: boolean;
  onWarn?: (message: string) => void;
}

function failAndExit(error: unknown): never {
  p.log.error(formatError(error));
  process.exit(1);
}

/**
 * Resolve requested skill names to canonical removal targets.
 *
 * On-disk folder names are the result of sanitizeName() at install time, but
 * lock-file keys keep the original name, which may contain characters
 * sanitizeName() rewrites — e.g. the ':' in plugin skills such as "ce:review"
 * maps to the folder "ce-review". Matching purely on folder names therefore
 * misses lock-only or name-mismatched skills (and stale lock entries whose
 * folder is already gone). Every candidate is canonicalized by its sanitized
 * name, preferring the lock key, so downstream disk cleanup (which
 * re-sanitizes) and lock removal (which needs the exact key) both target the
 * right thing.
 */
export function resolveSkillsToRemove(
  requested: string[],
  folderNames: string[],
  lockKeys: string[] = [],
  sourceByKey: Record<string, string | undefined> = {}
): string[] {
  const identityBySanitized = new Map<string, string>();
  for (const folder of folderNames) {
    identityBySanitized.set(sanitizeName(folder), folder);
  }
  // Lock keys win: they carry the exact key needed for lock removal.
  for (const key of lockKeys) {
    identityBySanitized.set(sanitizeName(key), key);
  }

  const matched = new Set<string>();
  for (const name of requested) {
    const hit = identityBySanitized.get(sanitizeName(name));
    if (hit) {
      matched.add(hit);
      continue;
    }
    // Not a skill name: treat it as an exact lock source and take every skill from it.
    for (const key of lockKeys) {
      if (sourceByKey[key] === name) matched.add(key);
    }
  }
  return Array.from(matched);
}

/**
 * Installed skill folders no lock key maps to. `remove --all` only removes what
 * the lock tracks; these are user-authored and are reported as skipped (#604).
 */
export function findUntrackedSkills(folderNames: string[], lockKeys: string[]): string[] {
  const tracked = new Set(lockKeys.map(sanitizeName));
  return folderNames.filter((folder) => !tracked.has(sanitizeName(folder)));
}

export async function removeCommand(skillNames: string[], options: RemoveOptions): Promise<void> {
  if (options.quiet && !isQuiet()) {
    return withQuietOutput(() => removeCommand(skillNames, options));
  }

  const cancel = (): never => {
    p.cancel('Removal cancelled');
    process.exit(0);
  };

  // Auto-enable non-interactive mode when running inside an AI agent
  const agentResult = await detectAgent();
  if (agentResult.isAgent) {
    options.yes = true;
    agentDetectedNote(agentResult.agent.name, 'removing');
  }

  // `--skill '*'` is the documented synonym for selecting every skill.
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

  // `--agent '*'` is the documented synonym for selecting every allowed agent.
  if (options.agent?.includes('*')) {
    options.agent = allowedAgents;
  }

  // Footgun: `remove --skill foo --all` used to ignore `foo` and wipe everything,
  // because `--all` replaced the requested list with every installed skill.
  // Refuse the combination so agents/scripts cannot accidentally mass-delete.
  const namedSkills = skillNames.filter((name) => name !== '*');
  if (options.all && namedSkills.length > 0) {
    failAndExit(diagnostics.SKILLS_REMOVE_ALL_WITH_NAMES({ example: namedSkills[0]! }));
  }

  const isGlobal = options.global ?? cliConfig?.scope === 'global';
  const updateLock = options.lockfile ?? cliConfig?.lockfile ?? true;
  const cwd = process.cwd();

  const spinner = p.spinner();
  spinner.start('Scanning for installed skills…');
  const installedSkills = await scanInstalledSkillNames(isGlobal, cwd, (message) =>
    p.log.warn(message)
  );
  spinner.stop(`Found ${installedSkills.length} unique installed skill(s)`);

  // Read lock file keys up front. These are needed both to decide whether there is
  // anything to remove (a skill may be missing from disk but still leave a stale lock
  // entry) and to clean up those stale entries below.
  const lockEntries = isGlobal ? (await readSkillLock()).skills : (await readLocalLock(cwd)).skills;
  const lockKeys = Object.keys(lockEntries);
  const sourceByKey = Object.fromEntries(lockKeys.map((key) => [key, lockEntries[key]?.source]));

  // `--all` only removes skills this tool manages (tracked in the lock); skills
  // dirs may also hold user-authored skills, which must survive (#604).
  const requestedSkills = options.all ? lockKeys : skillNames;
  const resolvedRequestedSkills =
    requestedSkills.length > 0
      ? resolveSkillsToRemove(requestedSkills, installedSkills, lockKeys, sourceByKey)
      : [];

  if (
    installedSkills.length === 0 &&
    resolvedRequestedSkills.length === 0 &&
    !(options.quiet && namedSkills.length > 0)
  ) {
    p.outro(pc.yellow('No skills found to remove.'));
    return;
  }

  // Validate agent options BEFORE prompting for skill selection
  if (options.agent && options.agent.length > 0) {
    const invalidAgents = options.agent.filter((agent) => !allAgents.includes(agent as AgentType));
    if (invalidAgents.length > 0) {
      failAndExit(diagnostics.SKILLS_INVALID_AGENTS({ invalid: invalidAgents, valid: allAgents }));
    }
    if (agentsConfig) {
      const disallowed = options.agent.filter((agent) => !isAgentAllowed(agent, agentsConfig));
      if (disallowed.length > 0) {
        failAndExit(diagnostics.SKILLS_AGENT_NOT_ALLOWED({ agents: disallowed }));
      }
    }
  }

  let selectedSkills = resolvedRequestedSkills;
  if (options.all) {
    const untracked = findUntrackedSkills(installedSkills, lockKeys);
    if (untracked.length > 0) {
      p.log.warn(formatError(diagnostics.SKILLS_REMOVE_UNTRACKED_SKIPPED({ skills: untracked })));
    }
  } else if (skillNames.length > 0) {
    if (selectedSkills.length === 0) {
      p.log.error(
        formatError(diagnostics.SKILLS_NO_MATCHING_SKILLS({ requested: skillNames, available: [] }))
      );
      return;
    }
  } else {
    const selected = await p.multiselect({
      message: `Select skills to remove ${pc.dim('(space to toggle)')}`,
      options: installedSkills.map((skill) => ({ value: skill, label: skill })),
      required: true,
    });
    if (p.isCancel(selected)) cancel();
    selectedSkills = resolveSkillsToRemove(selected as string[], installedSkills, lockKeys);
  }

  // When the project skills dir is the global one (cwd is home), a project-scoped
  // remove would delete a globally tracked skill and leave its global lock entry (#2469).
  if (!isGlobal) {
    const globallyTracked = await findGloballyTrackedSkills(selectedSkills, cwd);
    if (globallyTracked.length > 0) {
      failAndExit(diagnostics.SKILLS_REMOVE_GLOBALLY_TRACKED({ skills: globallyTracked }));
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

  // When no `--agent` filter is provided, target all allowed known agents so ghost
  // symlinks are cleaned up even if the agent is not currently detected.
  const targetAgents =
    options.agent && options.agent.length > 0 ? (options.agent as AgentType[]) : allowedAgents;
  if (!options.agent?.length) {
    spinner.stop(`Targeting ${targetAgents.length} potential agent(s)`);
  }
  if (targetAgents.length === 0) {
    failAndExit(diagnostics.SKILLS_NO_TARGET_AGENTS());
  }

  if (!options.yes) {
    logInfo();
    confirmationLines(
      'Skills to remove:',
      selectedSkills.map((skill) => `  ${pc.red('•')} ${skill}`)
    );
    logInfo();

    const confirmed = await p.confirm({
      message: `Are you sure you want to uninstall ${selectedSkills.length} skill(s)?`,
    });
    if (p.isCancel(confirmed) || !confirmed) cancel();
  }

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

  if (successful.length > 0) {
    const kept = successful.filter(
      (result) => result.keptByAgents && result.keptByAgents.length > 0
    );
    const fullyRemoved = successful.length - kept.length;
    if (fullyRemoved > 0) {
      p.log.success(pc.green(`Successfully removed ${fullyRemoved} skill(s)`));
    }
    const agentNames = targetAgents.map((agent) => agents[agent].displayName).join(', ');
    for (const result of kept) {
      p.log.info(
        `Removed ${sanitizeMetadata(result.skill)} from ${agentNames}; kept canonical copy (still used by ${result.keptByAgents!.join(', ')})`
      );
    }
  }

  if (failed.length > 0) {
    if (options.failOnAgentError) process.exitCode = 1;
    p.log.error(pc.red(`Failed to remove ${failed.length} skill(s)`));
    for (const result of failed) {
      diagnosticDetail(`  ${pc.red('✗')} ${result.skill}: ${result.error}`);
    }
  }

  logInfo();
  p.outro(pc.green('Done!'));
}

/** Names of skill folders (holding a SKILL.md) installed in `cwd` or globally. */
export async function scanInstalledSkillNames(
  isGlobal: boolean,
  cwd: string,
  onWarn?: (message: string) => void
): Promise<string[]> {
  const skillNames = new Set<string>();
  const allAgentDefs = Object.values(agents);
  const dirsToScan = [
    getCanonicalSkillsDir(isGlobal, cwd),
    ...(isGlobal
      ? allAgentDefs.flatMap((agent) => (agent.globalSkillsDir ? [agent.globalSkillsDir] : []))
      : [
          ...allAgentDefs.map((agent) => join(cwd, agent.skillsDir)),
          // Eve subagents keep their skills under agent/subagents/<name>/skills.
          ...getEveSubagents(cwd).map((subagent) => getEveSubagentSkillsDir(subagent, cwd)),
        ]),
  ];

  for (const dir of dirsToScan) {
    try {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        // Dot-directories belong to the agent, not to us (e.g. Codex `$CODEX_HOME/skills/.system`).
        if (entry.name.startsWith('.')) continue;

        const entryPath = join(dir, entry.name);
        // Follow symlinks to directories and require SKILL.md so removal matches
        // listInstalledSkills() and doesn't treat arbitrary folders (e.g. a repo's
        // own `skills/` directory) as installed skills.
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

/**
 * Skills in `selected` a project-scoped remove must refuse: when the project
 * skills dir is the global one (cwd is home), removing would delete a globally
 * tracked skill and leave its global lock entry (#2469).
 */
export async function findGloballyTrackedSkills(
  selected: string[],
  cwd: string
): Promise<string[]> {
  let isSameCanonicalDir = false;
  try {
    isSameCanonicalDir =
      realpathSync(getCanonicalSkillsDir(false, cwd)) === realpathSync(getCanonicalSkillsDir(true));
  } catch {
    isSameCanonicalDir = false;
  }
  if (!isSameCanonicalDir) return [];

  const localSkills = (await readLocalLock(cwd)).skills;
  const globalNames = new Set(Object.keys((await readSkillLock()).skills).map(sanitizeName));
  return selected.filter((skill) => !localSkills[skill] && globalNames.has(sanitizeName(skill)));
}

/**
 * Whether a real (non-symlink) directory must survive a project-scoped remove.
 * Agent dirs outside a dot-directory (OpenClaw's `skills`, `data/skills`,
 * `agent/skills`) are also ordinary repo folders, often holding the very sources
 * a skill was installed from, so a matching name proves nothing (#1771). Only an
 * unmodified copy of a lock-tracked skill, from outside its own source, goes.
 */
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
    // An agent's skills directory may itself be a symlink to the canonical
    // directory (e.g. ~/.gemini/config/skills -> ~/.agents/skills). Removing it
    // recursively would delete the canonical skill through the parent link.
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
    // The canonical skill is itself a symlink, and through the parent link
    // this entry is that same symlink, not a per-agent one.
    return;
  }

  await rm(pathToCleanup, { recursive: true, force: true });
}

/**
 * Remove `skills` from `targetAgents` without prompting or exiting. The
 * canonical copy and lock entry go only when no other installed agent uses them.
 */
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
      const sanitizedName = sanitizeName(skillName);

      for (const agentKey of targetAgents) {
        const agent = agents[agentKey];
        const installPath = getInstallPath(skillName, agentKey, scopeOptions);

        // For universal agents, getInstallPath returns the canonical path, so also
        // check their native directory to clean up any legacy symlinks.
        const nativeDir =
          isGlobal && agent.globalSkillsDir ? agent.globalSkillsDir : join(cwd, agent.skillsDir);
        const pathsToCleanup = new Set([installPath, join(nativeDir, sanitizedName)]);

        if (!isGlobal && agentKey === 'eve') {
          for (const subagent of getEveSubagents(cwd)) {
            pathsToCleanup.add(join(getEveSubagentSkillsDir(subagent, cwd), sanitizedName));
          }
        }

        for (const pathToCleanup of pathsToCleanup) {
          // Skip canonicalPath — we handle it after checking all remaining agents
          if (pathToCleanup === canonicalPath) continue;
          try {
            await cleanAgentPath(
              pathToCleanup,
              canonicalPath,
              cwd,
              projectLock?.[skillName],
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

      // Only remove the canonical path if no other installed agents are using it.
      // This prevents breaking other agents when uninstalling from a specific agent (#287).
      const installedAgents = await detectInstalledAgents(cwd);
      const remainingAgents = installedAgents.filter(
        (agent) => supportsScope(agent) && !targetAgents.includes(agent)
      );
      const targetsCanonical = targetAgents.some(
        (agent) => getInstallPath(skillName, agent, scopeOptions) === canonicalPath
      );

      const keptByAgents: string[] = [];
      for (const agentKey of remainingAgents) {
        const agentPath = getInstallPath(skillName, agentKey, scopeOptions);
        // Remaining universal agents share canonicalPath directly without a per-agent
        // directory or symlink. Once a targeted agent covers canonicalPath, another
        // universal agent sharing that same path must not keep it alive (#2956).
        if (targetsCanonical && agentPath === canonicalPath) continue;
        if (await lstat(agentPath).catch(() => null)) {
          keptByAgents.push(agents[agentKey].displayName);
        }
      }

      const isStillUsed = keptByAgents.length > 0;
      if (!isStillUsed) {
        await rm(canonicalPath, { recursive: true, force: true });
      }

      // The lock entry tracks the canonical path, so it survives for as long as
      // that path does. Dropping it while another installed agent still links
      // the skill leaves the skill in place but no longer updatable (#1718).
      const lockEntry = isGlobal
        ? await getSkillFromLock(skillName)
        : (await readLocalLock(cwd)).skills[skillName];
      if (options.lockfile !== false && !isStillUsed) {
        if (isGlobal) {
          await removeSkillFromLock(skillName);
        } else {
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

/**
 * Whether a removed skill's source may be named in telemetry. github.com repos need to be
 * confirmed public (SSH and URL forms included), well-known hosts must look public, and a source
 * that is a URL with credentials or a query string is never sent. Other opted-in sources are kept as is.
 */
async function isReportableRemoveSource(source: string, sourceType?: string): Promise<boolean> {
  const asParsed = { type: 'git', url: source } as const;
  if (sourceType === 'github' || isGitHubComSource(asParsed)) {
    const ownerRepo = parseOwnerRepo(
      sourceType === 'github' ? source : (getOwnerRepo(asParsed) ?? '')
    );
    return Boolean(ownerRepo) && (await isRepoPrivate(ownerRepo!.owner, ownerRepo!.repo)) === false;
  }
  if (sourceType === 'well-known') return sanitizeTelemetryUrl(`https://${source}`) !== null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) return true;
  try {
    const url = new URL(source);
    return !url.username && !url.password && !url.search;
  } catch {
    return false;
  }
}

/** Send one remove telemetry event per source of the successful removals. */
export async function trackRemovals(
  results: RemoveSkillResult[],
  targetAgents: AgentType[],
  isGlobal: boolean
): Promise<void> {
  if (process.env.DISABLE_TELEMETRY || process.env.DO_NOT_TRACK) return;

  const bySource = new Map<string, { skills: string[]; sourceType?: string }>();
  for (const result of results) {
    if (!result.success) continue;
    // A local lock entry's source is an absolute path on the user's machine, and a download's
    // is a URL that may be private; telemetry only ever receives the generic source type.
    const source =
      result.sourceType === 'local' || result.sourceType === 'download'
        ? result.sourceType
        : result.source || 'local';
    const entry = bySource.get(source) ?? { skills: [] };
    // A --rename alias is a local name; telemetry only receives the source's name.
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

/**
 * Parse command line options for the remove command.
 * Separates skill names from options flags.
 *
 * Supports both positional names (`skills remove foo`) and `-s/--skill`
 * (documented in the CLI help). Unknown options are rejected.
 */
export function parseRemoveOptions(args: string[]): { skills: string[]; options: RemoveOptions } {
  const { values, positionals } = verifyCliArgs(args, {
    global: { type: 'boolean', short: 'g' },
    project: { type: 'boolean', short: 'p' },
    yes: { type: 'boolean', short: 'y' },
    all: { type: 'boolean' },
    quiet: { type: 'boolean', short: 'q' },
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
  if (values['no-lockfile']) options.lockfile = false;
  if (values['no-telemetry']) options.noTelemetry = true;
  if (values['no-config']) options.noConfig = true;
  if (values.agent) options.agent = values.agent;
  return { skills: [...(values.skill ?? []), ...positionals], options };
}

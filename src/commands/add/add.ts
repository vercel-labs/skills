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
  agentDetectedNote,
} from '../../ui/prompts.ts';
import { pc } from '../../ui/color.ts';
import { formatList, kebabToTitle, shortenPath } from '../../ui/format.ts';
import { existsSync } from 'fs';
import {
  parseSource,
  getOwnerRepo,
  parseOwnerRepo,
  lookupGitHubRepo,
  withCanonicalGitHubRepo,
} from '../../sources/parser.ts';
import { searchMultiselect } from '../../ui/search-multiselect.ts';
import type { Diagnostic } from 'nostics';
import { diagnostics, formatError, gitCloneDiagnostics } from '../../diagnostics.ts';
import {
  getSkillDisplayName,
  filterSkillsForAdd,
  matchSkillExclusions,
  shouldInstallInternalSkills,
} from '../../skills/discovery.ts';
import { isSkillInstalled, getCanonicalPath, type InstallMode } from '../../agents/installer.ts';
import { agents, getEveSubagents } from '../../agents/definitions.ts';
import { track } from '../../utils/telemetry.ts';
import {
  buildJsonSecurity,
  buildSecurityLines,
  fetchAuditData,
  hasFlaggedAudits,
  isAuditEnabled,
  type AuditResponse,
  type JsonSecurityInfo,
} from '../../security/audit.ts';
import { detectAgent, getAgentType } from '../../agents/detect.ts';
import { getSkillLockPath, isPromptDismissed, dismissPrompt } from '../../lock/global.ts';
import {
  addSkillToLocalLock,
  getLocalLockPath,
  readLocalLock,
  type LocalSkillLockEntry,
} from '../../lock/local.ts';
import type { Skill, AgentType } from '../../types.ts';
import { type BlobFallback } from '../../sources/blob.ts';
import { parseCliArgs } from '../args.ts';
import {
  isNotionSource,
  parseNotionSkillUrl,
  prepareNotionPackSource,
  prepareNotionSkillSource,
} from '../notion-test.ts';
import {
  buildInstallTargets,
  defaultInstallMode,
  ensureUniversalAgents,
  exitInstallationCancelled,
  isCancelled,
  promptForInstallScope,
  chooseTargetAgents,
  promptForInstallMode,
  skipAgentsWithoutGlobalDir,
  targetDisplayName,
  targetKey,
} from './targets.ts';
import {
  applyRename,
  cleanup,
  downloadLockFields,
  getSkillRepoPaths,
  installToTargets,
  lockedSourceName,
  projectLockEntry,
  recordGlobalLock,
  includesNamedInternalSkills,
  reportLockWriteFailure,
  resolveSkills,
  sourceSkillHash,
  sourceSkillName,
  telemetrySkillFiles,
  type DownloadRoot,
  validateRename,
} from './pipeline.ts';
import { handleWellKnownSkills } from './well-known.ts';
import {
  reportInstallResults,
  groupByPlugin,
  pushByPlugin,
  printDone,
  buildTargetSummaryLines,
  categoryConflictLine,
  checkInstallPlan,
  formatEveInstallPromptMessage,
  logAutoSelectedSkills,
  startUpdateNotice,
  warnCategoryConflicts,
} from './output.ts';

export interface AddOptions {
  global?: boolean;
  agent?: string[];
  yes?: boolean;
  skill?: string[];
  /** Skill names or glob patterns to omit from this installation. */
  exclude?: string[];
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
  /** Skip skills.sh security audit checks. */
  bypassAudit?: boolean;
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
  security?: JsonSecurityInfo | null;
  reason?: string;
  error?: string;
  /** Present when the blob fast path failed and the install fell back to a git clone. */
  fallback?: BlobFallback;
}

const EXCLUDED_SKILL_REASON = 'Excluded by --exclude';

async function selectAddSkills(
  discovered: Skill[],
  requested: string[],
  exclusions: string[] | undefined
) {
  const excluded = await matchSkillExclusions(discovered, exclusions, (skill) => [
    getSkillDisplayName(skill),
  ]);
  const available = discovered.filter((skill) => !excluded.has(skill));
  const included = new Set<Skill>();
  const skipped: Array<{ name: string; excluded: boolean }> = [];
  for (const name of requested) {
    // Resolve exact matches and slug fallback against the complete source.
    const matches = filterSkillsForAdd(discovered, [name]);
    const kept = matches.filter((skill) => !excluded.has(skill));
    for (const skill of kept) included.add(skill);
    if (kept.length === 0) skipped.push({ name, excluded: matches.length > 0 });
  }
  return {
    available,
    selected: requested.length > 0 ? available.filter((skill) => included.has(skill)) : available,
    skipped,
  };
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

  // The agents named on the command line; the agent-context defaults below are not named.
  const namedAgents = options.agent;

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
    agentDetectedNote(agentResult.agent.name, 'installing');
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
      const installedTo = await handleWellKnownSkills(
        source,
        parsed.url,
        options,
        spinner,
        namedAgents
      );
      if (installedTo) {
        await promptForFindSkills(options, installedTo);
        return;
      }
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

    const requested = options.skill?.includes('*') ? [] : (options.skill ?? []);
    const select = (skills: Skill[]) =>
      selectAddSkills(skills, options.list ? [] : requested, options.exclude);
    let snapshotSelection: Awaited<ReturnType<typeof selectAddSkills>> | undefined;
    const resolved = await resolveSkills(
      parsed,
      {
        includeInternal,
        fullDepth: options.fullDepth,
        requestedSkills: options.skill,
        cliSkillPatterns: true,
        selectBlobSkills: options.exclude?.length
          ? async (candidates) => {
              snapshotSelection = await select(candidates);
              return options.list ? [] : snapshotSelection.selected;
            }
          : undefined,
      },
      spinner
    );
    // Notion is staged as a local dir; lock each skill to the page or pack it came from.
    if (notionDownloads) resolved.downloads = notionDownloads;
    const { blobResult, skills: discoveredSkills } = resolved;
    // Use the selection from metadata only if the snapshot path succeeded.
    const snapshot = blobResult ? snapshotSelection : undefined;
    // a Notion source already owns tempDir; a local resolve has none of its own
    tempDir = resolved.tempDir ?? tempDir;

    if (discoveredSkills.length === 0 && !snapshot) {
      spinner.stop(pc.red('No skills found'));
      const error = diagnostics.SKILLS_NO_VALID_SKILLS();
      errorOutro(pc.red(formatError(error)));
      await cleanup(tempDir);
      emitJsonAndExit(1, error.message);
    }

    const selection = snapshot ?? (await select(discoveredSkills));
    const { available: skills, skipped } = selection;
    if (skills.length === 0 && (options.list || requested.length === 0)) {
      spinner.stop('All discovered skills were excluded');
      p.outro('All discovered skills were excluded; nothing was installed.');
      await cleanup(tempDir);
      emitJsonAndExit(0);
    }

    if (!blobResult || snapshot) {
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

      const printAvailable = (list: Skill[]) => {
        for (const skill of list) {
          p.log.message(`  ${pc.cyan(getSkillDisplayName(skill))}`);
          p.log.message(`    ${pc.dim(skill.description)}`);
        }
      };
      const { groups, ungrouped } = groupByPlugin(skills);
      for (const [title, group] of groups) {
        console.log(pc.bold(title));
        printAvailable(group);
        console.log();
      }
      if (ungrouped.length > 0) {
        if (groups.length > 0) console.log(pc.bold('General'));
        printAvailable(ungrouped);
      }

      console.log();
      p.outro('Use --skill <name> to install specific skills');
      await cleanup(tempDir);
      emitJsonAndExit(0);
    }

    let selectedSkills = snapshot ? discoveredSkills : selection.selected;
    const logChosen = (chosen: Skill[]): void =>
      logAutoSelectedSkills(
        chosen.map((s) => ({ label: getSkillDisplayName(s), description: s.description }))
      );

    if (requested.length > 0) {
      if (jsonMode) {
        for (const { name, excluded } of skipped) {
          jsonResults.push({
            name,
            status: 'skipped',
            reason: excluded ? EXCLUDED_SKILL_REASON : 'No matching skill found in source',
          });
        }
      }

      if (selectedSkills.length === 0) {
        const missing = skipped.filter((entry) => !entry.excluded).map((entry) => entry.name);
        if (missing.length === 0) {
          p.outro('All requested skills were excluded; nothing was installed.');
          await cleanup(tempDir);
          emitJsonAndExit(0);
        }
        const error = diagnostics.SKILLS_NO_MATCHING_SKILLS({
          requested: missing,
          available: skills.map(getSkillDisplayName),
        });
        p.log.error(formatError(error));
        await cleanup(tempDir);
        emitJsonAndExit(1, error.message);
      }

      p.log.info(
        `Selected ${selectedSkills.length} skill${selectedSkills.length !== 1 ? 's' : ''}: ${selectedSkills.map((s) => pc.cyan(getSkillDisplayName(s))).join(', ')}`
      );
    } else if (options.skill?.includes('*') || selectedSkills.length === 1 || options.yes) {
      logChosen(selectedSkills);
    } else {
      // Sort skills by plugin name first, then by skill name
      const sortedSkills = [...selectedSkills].sort((a, b) => {
        if (a.pluginName && !b.pluginName) return -1;
        if (!a.pluginName && b.pluginName) return 1;
        if (a.pluginName && b.pluginName && a.pluginName !== b.pluginName) {
          return a.pluginName.localeCompare(b.pluginName);
        }
        return getSkillDisplayName(a).localeCompare(getSkillDisplayName(b));
      });

      // Check if any skills have plugin grouping
      const hasGroups = sortedSkills.some((s) => s.pluginName);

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
    const auditPromise =
      !options.bypassAudit && isAuditEnabled() && ownerRepoForAudit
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

    const chosen = await chooseTargetAgents(options, spinner, {
      onCancel: () => cleanup(tempDir),
      eve: {
        interactive: !agentResult.isAgent,
        promptMessage: formatEveInstallPromptMessage(selectedSkills),
      },
    });
    let targetAgents = chosen.agents;
    let scope = chosen.scope;
    if (chosen.explicit) for (const agent of targetAgents) explicitlySelectedAgents.add(agent);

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
      agent: namedAgents,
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
      installMode = await promptForInstallMode(() => cleanup(tempDir));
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

    // Check which skills would be overwritten or blocked by a category directory
    const { overwriteStatus, categoryConflicts } = await checkInstallPlan(
      selectedSkills.map((skill) => skill.name),
      installTargets,
      installGlobally
    );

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

    pushByPlugin(summaryLines, selectedSkills, printSkillSummary);

    logInfo();
    confirmationNote(summaryLines.join('\n'), 'Installation Summary', !options.yes);

    // Await and display security audit results (started earlier in parallel)
    // Wrapped in try/catch so a failed audit fetch never blocks installation.
    let auditDataForJson: AuditResponse | null = null;
    let hasFlaggedAudit = false;
    try {
      const auditData = await auditPromise;
      auditDataForJson = auditData;
      if (auditData && ownerRepoForAudit) {
        hasFlaggedAudit = hasFlaggedAudits(auditData, auditSlugs);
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
      const confirmed = await p.confirm({
        message: 'Proceed with installation?',
        ...(hasFlaggedAudit && { initialValue: false }),
      });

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
      // A GitHub repo is tracked only when confirmed public; unknown (null) errs
      // on the side of caution. Non-GitHub sources have no privacy lookup.
      const isPublic = parseOwnerRepo(normalizedSource)
        ? (await repoPrivacyPromise) === false
        : true;
      if (isPublic) {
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
          security: buildJsonSecurity(auditDataForJson, sourceSkillName(skill), ownerRepoForAudit),
          ...(resolved.blobFallback && { fallback: resolved.blobFallback }),
        });
      }
      emitJson();
      // Explicit exclusions are intentional skips, unlike missing skill names.
      if (
        failed.length > 0 ||
        jsonResults.some(
          (result) => result.status === 'skipped' && result.reason !== EXCLUDED_SKILL_REASON
        )
      ) {
        process.exitCode = 1;
      }
      return; // the finally block handles tempDir cleanup
    }

    reportInstallResults(results, targetAgents, installGlobally, cwd);

    warnCategoryConflicts(categoryConflicts);
    await printDone(updateNotice);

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
 * Prompt user to install the find-skills skill after their first installation.
 */
export async function promptForFindSkills(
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
  exclude: { type: 'list', value: 'a skill name or pattern' },
  metadata: { type: 'string', value: 'a JSON value' },
  'full-depth': { type: 'boolean' },
  json: { type: 'boolean' },
  quiet: { type: 'boolean', short: 'q' },
  copy: { type: 'boolean' },
  subagent: { type: 'list', value: 'a subagent name' },
  rename: { type: 'string', value: 'a skill name' },
  'bypass-audit': { type: 'boolean' },
} as const;

// A ']' can be the first member of a bracket expression, or part of a POSIX
// class such as [:digit:]. Only a complete expression hides its contents.
function characterClassEnds(value: string): Map<number, number> {
  const ends = new Map<number, number>();
  let start = -1;
  let firstMember = 0;
  for (const token of value.matchAll(/\\[\s\S]|\[:[a-z]+:\]|\[|\]/gi)) {
    if (token[0] === '[' && start === -1) {
      start = token.index;
      const negated = value[start + 1] === '!' || value[start + 1] === '^';
      firstMember = start + (negated ? 2 : 1);
    } else if (token[0] === ']' && start !== -1 && token.index > firstMember) {
      ends.set(start, token.index);
      start = -1;
    }
  }
  return ends;
}

function splitExcludePatterns(value: string): string[] {
  const classes = characterClassEnds(value);
  const braces: number[] = [];
  const extglobs: number[] = [];
  const commas: number[] = [];
  for (let i = 0; i < value.length; i++) {
    const char = value[i]!;
    const classEnd = classes.get(i);
    if (classEnd !== undefined) i = classEnd;
    else if (char === '\\') i++;
    else if (char === ',') commas.push(i);
    else if (char === '{') braces.push(i);
    else if ('?*+@!'.includes(char) && value[i + 1] === '(') {
      extglobs.push(i);
      i++;
    } else if (char === '}' || char === ')') {
      const start = (char === '}' ? braces : extglobs).pop();
      // An unmatched opener is literal. Discard commas only once its group closes.
      if (start !== undefined) {
        while (commas.length && commas[commas.length - 1]! > start) commas.pop();
      }
    }
  }

  let start = 0;
  commas.push(value.length);
  return commas
    .map((end) => {
      const pattern = value.slice(start, end).trim();
      start = end + 1;
      return pattern;
    })
    .filter(Boolean);
}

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
    exclude: values.exclude?.flatMap(splitExcludePatterns),
    fullDepth: values['full-depth'],
    json: values.json,
    quiet: values.quiet,
    copy: values.copy,
    subagent: values.subagent,
    bypassAudit: values['bypass-audit'],
  };

  if (values.exclude && options.exclude?.length === 0) {
    errors.push(
      diagnostics.SKILLS_INVALID_OPTION_VALUE({
        option: '--exclude',
        expected: 'at least one skill name or pattern',
      })
    );
  }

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

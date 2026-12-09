import {
  p,
  isQuiet,
  withQuietOutput,
  logInfo,
  errorOutro,
  silentSpinner,
  diagnosticDetail,
  securityNote,
  agentDetectedNote,
} from '../../ui/prompts.ts';
import { pc } from '../../ui/color.ts';
import { kebabToTitle } from '../../ui/format.ts';
import { existsSync } from 'fs';
import {
  getOwnerRepo,
  lookupGitHubRepo,
  parseAddSource,
  withCanonicalGitHubRepo,
} from '../../sources/parser.ts';
import { searchMultiselect } from '../../ui/search-multiselect.ts';
import type { Diagnostic } from 'nostics';
import { diagnostics, formatError, gitCloneDiagnostics } from '../../diagnostics.ts';
import {
  filterSkillsForAdd,
  getSkillDisplayName,
  matchSkillExclusions,
  shouldInstallInternalSkills,
} from '../../skills/discovery.ts';
import { isSkillInstalled } from '../../agents/installer.ts';
import { getEveSubagents } from '../../agents/definitions.ts';
import {
  buildJsonSecurity,
  buildSecurityLines,
  fetchAuditData,
  hasFlaggedAudits,
  isAuditEnabled,
  type AuditResponse,
} from '../../security/audit.ts';
import { detectAgent, getAgentType } from '../../agents/detect.ts';
import { getSkillLockPath, isPromptDismissed, dismissPrompt } from '../../lock/global.ts';
import { getLocalLockPath, readLocalLock } from '../../lock/local.ts';
import type { Skill, AgentType } from '../../types.ts';
import { parseCliArgs } from '../args.ts';
import { isAgentAllowed } from '../../api/config.ts';
import type { SkillsConfig } from '../../api/types.ts';
import {
  isNotionSource,
  parseNotionSkillUrl,
  prepareNotionPackSource,
  prepareNotionSkillSource,
} from '../notion-test.ts';
import * as targets from './targets.ts';
import * as pipeline from './pipeline.ts';
import { handleWellKnownSkills } from './well-known.ts';
import * as output from './output.ts';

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
  includeInternal?: boolean;
  lockfile?: boolean;
  copy?: boolean;
  symlink?: boolean;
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
  /** Force skills.sh security audit checks (overrides `audit: false` in config). */
  audit?: boolean;
  /** Add or skip adding project-scoped installed skill paths to `.gitignore`. */
  gitignore?: boolean;
  /** Disable telemetry for this invocation (`--no-telemetry`). */
  noTelemetry?: boolean;
  /** Ignore local and global config files (`--no-config`). */
  noConfig?: boolean;
  /** Resolved CLI config from YAML files and curated env vars. */
  config?: SkillsConfig;
}

function selectAddSkills(
  discovered: Skill[],
  requested: string[],
  exclusions: string[] | undefined
) {
  const excluded = matchSkillExclusions(discovered, exclusions, (skill) => [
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
  const jsonMode = options.json === true;
  let shownNonInteractiveTip = false;
  let tempDir: string | null = null;

  // ─── JSON output mode ───
  // Suppress all decorated stdout (clack banners, spinners, notes) and emit a
  // single JSON array on stdout instead. Human error text goes to stderr.
  const jsonResults: Array<Record<string, unknown>> = [];
  const originalStdoutWrite = process.stdout.write;
  let stdoutSuppressed = false;
  let jsonEmitted = false;

  if (jsonMode) {
    // Keep stdout reserved for the JSON value while preserving human-facing
    // progress and diagnostics on stderr, as promised by the command contract.
    process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
    stdoutSuppressed = true;
  }

  const restoreStdout = () => {
    if (stdoutSuppressed) {
      process.stdout.write = originalStdoutWrite;
      stdoutSuppressed = false;
    }
  };

  const emitJson = () => {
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
  const exitJson: (code: number, errorText?: string) => never = (code, errorText) => {
    if (jsonMode) {
      if (errorText !== undefined) {
        console.error(errorText);
        jsonResults.push({ status: 'failed', error: errorText });
      }
      emitJson();
    }
    process.exit(code);
  };

  // Safety net for exit paths outside this function (e.g. nested helpers):
  // guarantee stdout carries one parseable array even then.
  if (jsonMode) process.once('exit', emitJson);

  const failAndExit = async (error: unknown, useOutro = false): Promise<never> => {
    if (useOutro) errorOutro(pc.red(formatError(error)));
    else p.log.error(formatError(error));
    await pipeline.cleanup(tempDir);
    exitJson(1, pipeline.errorMessage(error));
  };

  const showNonInteractiveTip = () => {
    if (!shownNonInteractiveTip) {
      p.log.message(
        pc.dim('Tip: use the --yes (-y) and --global (-g) flags to install without prompts.')
      );
      shownNonInteractiveTip = true;
    }
  };

  if (!source) {
    if (options.quiet) {
      const errorText = formatError(diagnostics.SKILLS_MISSING_ARGUMENT({ name: 'source' }));
      if (!jsonMode) p.log.error(errorText);
      exitJson(1, errorText);
    }
    const banner = `${pc.bgRed(pc.white(pc.bold(' ERROR ')))} ${pc.red('Missing required argument: source')}`;
    const usage = `    ${pc.cyan('npx skills add')} ${pc.yellow('<source>')} ${pc.dim('[options]')}`;
    const example = `    ${pc.cyan('npx skills add')} ${pc.yellow('vercel-labs/agent-skills')}`;
    for (const line of [
      '',
      banner,
      '',
      pc.dim('  Usage:'),
      usage,
      '',
      pc.dim('  Example:'),
      example,
      '',
    ]) {
      logInfo(line);
    }
    exitJson(1, 'Missing required argument: source');
  }

  // Apply explicit config defaults when the corresponding CLI flag was not supplied.
  const config = options.config;
  const agentsConfig = config?.agents;
  if (options.global === undefined && config?.scope !== undefined) {
    options.global = config.scope === 'global';
  }
  if (options.fullDepth === undefined && config?.fullDepth !== undefined) {
    options.fullDepth = config.fullDepth;
  }
  const writeLockfile = options.lockfile ?? config?.lockfile ?? true;

  // Capture command-line intent before agent-context detection or config defaults
  // populate options.agent.
  // A global --all overrides named agents. Project installs still use the
  // original names to decide which missing agent directories to create.
  const initialExplicitAgents =
    (options.global && options.all) || options.agent?.includes('*')
      ? []
      : ((options.agent as AgentType[] | undefined) ?? []);
  const explicitlySelected = new Set<AgentType>(initialExplicitAgents);

  // --all implies --skill '*' and --agent '*' and -y
  if (options.all) {
    options.skill = ['*'];
    options.agent = ['*'];
    options.yes = true;
  }

  // Apply configured default agents when no --agent flag was supplied.
  if (!options.agent && agentsConfig?.default?.length) {
    const allowedDefaults = agentsConfig.default.filter((agent) =>
      isAgentAllowed(agent, agentsConfig)
    );
    if (allowedDefaults.length === 0) await failAndExit(diagnostics.SKILLS_NO_TARGET_AGENTS());
    options.agent = [...allowedDefaults];
    for (const agent of allowedDefaults) explicitlySelected.add(agent as AgentType);
  }

  // Auto-enable non-interactive mode when running inside an AI agent
  const agentResult = await detectAgent();
  if (agentResult.isAgent) {
    options.yes = true;
    // Auto-select the detected agent + universal agents (unless user explicitly specified agents)
    const detectedAgentType = !options.agent?.length ? getAgentType(agentResult.agent.name) : null;
    if (detectedAgentType) {
      const autoAgents = targets.ensureUniversalAgents([detectedAgentType]);
      options.agent = agentsConfig
        ? autoAgents.filter((agent) => isAgentAllowed(agent, agentsConfig))
        : autoAgents;
    }
  }

  if (options.quiet && (options.json || options.list)) {
    const expected = `used without ${options.json ? '--json' : '--list'}`;
    const errorText = formatError(
      diagnostics.SKILLS_INVALID_OPTION_VALUE({ option: '--quiet', expected })
    );
    if (!jsonMode) p.log.error(errorText);
    exitJson(1, errorText);
  }

  // --json is machine-oriented: never prompt. Require an explicit
  // non-interactive mode instead of hanging on (or cancelling) a prompt.
  if (jsonMode && !options.yes) {
    exitJson(1, 'The --json flag requires --yes (or --all) to run non-interactively.');
  }
  if (jsonMode && options.list) {
    exitJson(1, 'The --json flag cannot be combined with --list.');
  }

  logInfo();
  if (agentResult.isAgent) {
    agentDetectedNote(agentResult.agent.name, 'installing');
  } else {
    p.intro(pc.bgCyan(pc.black(' skills ')));
    if (!process.stdin.isTTY) showNonInteractiveTip();
  }

  // Validate --agent before fetching the source or prompting for skills, so a
  // typo fails immediately instead of after the user has picked their skills.
  if (options.agent && !options.agent.includes('*')) {
    const validationError = targets.validateRequestedAgents(options.agent, agentsConfig);
    if (validationError) await failAndExit(validationError);
  }

  try {
    let effectiveSource = source;
    let notionLabel: string | null = null;
    let notionDownloads: pipeline.DownloadRoot[] | undefined;

    const notionPageId = parseNotionSkillUrl(source);
    if (isNotionSource(source) || notionPageId) {
      const prepared = notionPageId
        ? await prepareNotionSkillSource(notionPageId)
        : await prepareNotionPackSource(options);
      if (!prepared) return;
      effectiveSource = prepared.rootDir;
      tempDir = prepared.tempDir;
      notionDownloads = prepared.downloads;
      // The pack selection or page URL already chose the skills to install.
      options.skill = ['*'];
      const packCount = 'packCount' in prepared ? prepared.packCount : null;
      notionLabel =
        packCount !== null
          ? `${packCount} selected Notion pack${packCount === 1 ? '' : 's'}`
          : 'Notion page';
    }

    const spinner = jsonMode ? silentSpinner : p.spinner();
    spinner.start('Parsing source…');
    let parsed = parseAddSource(effectiveSource);
    let directDownload = parsed.type === 'download' || notionLabel !== null;

    const baseSource = parsed.type === 'local' ? parsed.localPath! : parsed.url;
    const refPart = parsed.ref ? ` @ ${pc.yellow(parsed.ref)}` : '';
    const subpathPart = parsed.subpath ? ` (${parsed.subpath})` : '';
    const filterPart = parsed.skillFilter ? ` ${pc.dim('@')}${pc.cyan(parsed.skillFilter)}` : '';
    spinner.stop(`Source: ${notionLabel ?? `${baseSource}${refPart}${subpathPart}${filterPart}`}`);

    // Kick off the GitHub repo lookup early so it runs in parallel with
    // cloning/discovering/installing. It gives privacy (telemetry and audit
    // gating) and the canonical name after a rename.
    const repoInfoPromise = lookupGitHubRepo(parsed);
    const repoPrivacyPromise = repoInfoPromise.then((info) => (info ? info.private : null));

    // Merge the source's selector with --skill before either install path selects skills.
    if (parsed.skillFilter && !(options.skill ??= []).includes(parsed.skillFilter)) {
      options.skill.push(parsed.skillFilter);
    }

    // Handle arbitrary URLs by trying well-known discovery first, then
    // falling back to a direct SKILL.md/archive download.
    if (parsed.type === 'well-known') {
      // The well-known flow has its own prompts and exit paths that do not
      // feed the JSON accumulator yet.
      if (jsonMode) exitJson(1, '--json is not yet supported for well-known skill sources.');
      const installedAgents = await handleWellKnownSkills(
        source,
        parsed.url,
        options,
        spinner,
        explicitlySelected
      );
      if (installedAgents) {
        await promptForFindSkills(options, installedAgents);
        return;
      }
      directDownload = true;
    }

    // A name opts into internal discovery; glob selectors are bulk requests.
    const autoIncludeInternal =
      pipeline.includesNamedInternalSkills(options.skill) ||
      shouldInstallInternalSkills() ||
      config?.includeInternal === true;
    const includeInternal = options.includeInternal ?? autoIncludeInternal;

    if (parsed.type === 'local') {
      spinner.start('Validating local path…');
      if (!existsSync(parsed.localPath!)) {
        spinner.stop(pc.red('Path not found'));
        await failAndExit(
          diagnostics.SKILLS_LOCAL_PATH_NOT_FOUND({ path: parsed.localPath! }),
          true
        );
      }
      spinner.stop('Local path validated');
    }

    const requested = options.skill?.includes('*') ? [] : (options.skill ?? []);
    const select = (skills: Skill[]) =>
      selectAddSkills(skills, options.list ? [] : requested, options.exclude);
    let snapshotSelection: ReturnType<typeof selectAddSkills> | undefined;
    const resolved = await pipeline.resolveSkills(
      parsed,
      {
        includeInternal,
        fullDepth: options.fullDepth,
        requestedSkills: options.skill,
        cliSkillPatterns: true,
        selectBlobSkills: options.exclude?.length
          ? (candidates) => {
              snapshotSelection = select(candidates);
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
    // A Notion source already owns tempDir; a local resolve has none of its own.
    tempDir = resolved.tempDir ?? tempDir;

    if (discoveredSkills.length === 0 && !snapshot) {
      spinner.stop(pc.red('No skills found'));
      await failAndExit(diagnostics.SKILLS_NO_VALID_SKILLS(), true);
    }

    const selection = snapshot ?? select(discoveredSkills);
    const { available: skills, skipped } = selection;
    if (skills.length === 0 && (options.list || requested.length === 0)) {
      spinner.stop('All discovered skills were excluded');
      p.outro('All discovered skills were excluded; nothing was installed.');
      await pipeline.cleanup(tempDir);
      exitJson(0);
    }

    if (!blobResult || snapshot) {
      spinner.stop(`Found ${pc.green(skills.length)} skill${skills.length > 1 ? 's' : ''}`);
    }

    // A renamed repo still clones under its old name; record the current one
    // so lock and telemetry do not keep the old name alive.
    const canonicalParsed = withCanonicalGitHubRepo(parsed, (await repoInfoPromise)?.fullName);
    if (canonicalParsed !== parsed) {
      const previousRepo = getOwnerRepo(parsed)!;
      const currentRepo = getOwnerRepo(canonicalParsed)!;
      // A case-only difference is the same repo, not worth a message.
      if (previousRepo.toLowerCase() !== currentRepo.toLowerCase()) {
        p.log.info(`${pc.cyan(previousRepo)} has moved to ${pc.cyan(currentRepo)}`);
      }
      parsed = canonicalParsed;
    }

    if (options.list) {
      output.showSkillList(
        skills.map((skill) => ({
          label: getSkillDisplayName(skill),
          description: skill.description,
          pluginName: skill.pluginName,
        })),
        'Use --skill <name> to install specific skills'
      );
      await pipeline.cleanup(tempDir);
      exitJson(0);
    }

    const onCancel = () => pipeline.cleanup(tempDir);
    const cancelAndExit = async (): Promise<never> => {
      await onCancel();
      targets.exitInstallationCancelled();
    };

    let selectedSkills = snapshot ? discoveredSkills : selection.selected;
    if (requested.length > 0) {
      if (jsonMode) {
        for (const { name, excluded } of skipped) {
          jsonResults.push({
            name,
            status: 'skipped',
            reason: excluded ? 'Excluded by --exclude' : 'No matching skill found in source',
          });
        }
      }
      if (selectedSkills.length === 0) {
        const missing = skipped.filter((entry) => !entry.excluded).map((entry) => entry.name);
        if (missing.length === 0) {
          p.outro('All requested skills were excluded; nothing was installed.');
          await pipeline.cleanup(tempDir);
          exitJson(0);
        }
        const error = diagnostics.SKILLS_NO_MATCHING_SKILLS({
          requested: missing,
          available: skills.map(getSkillDisplayName),
        });
        p.log.error(formatError(error));
        await pipeline.cleanup(tempDir);
        // Each missing selector already has its own skipped result.
        exitJson(1);
      }
      const selectedNames = selectedSkills
        .map((skill) => pc.cyan(getSkillDisplayName(skill)))
        .join(', ');
      p.log.info(
        `Selected ${selectedSkills.length} skill${selectedSkills.length !== 1 ? 's' : ''}: ${selectedNames}`
      );
    } else if (options.skill?.includes('*') || selectedSkills.length === 1 || options.yes) {
      output.logAutoSelectedSkills(
        selectedSkills.map((skill) => ({
          label: getSkillDisplayName(skill),
          description: skill.description,
        }))
      );
    } else {
      // Sort skills by plugin name first, then by skill name
      const sortedSkills = [...selectedSkills].sort(
        (a, b) =>
          Number(!a.pluginName) - Number(!b.pluginName) ||
          (a.pluginName ?? '').localeCompare(b.pluginName ?? '') ||
          getSkillDisplayName(a).localeCompare(getSkillDisplayName(b))
      );
      const hasPluginGroups = sortedSkills.some((skill) => skill.pluginName);
      const items = sortedSkills.map((skill) => ({
        value: skill,
        label: getSkillDisplayName(skill),
        group: hasPluginGroups
          ? skill.pluginName
            ? kebabToTitle(skill.pluginName)
            : 'Other'
          : undefined,
        detail: skill.description,
      }));

      const picked = await searchMultiselect({
        message: hasPluginGroups
          ? `Select skills to install ${pc.dim('(space to toggle)')}`
          : 'Select skills to install',
        items,
        required: true,
        maxVisible: 20,
        searchable: !hasPluginGroups,
        showDetail: true,
        showSelectedSummary: false,
        selectGroups: hasPluginGroups,
        selectAll: true,
      });
      if (targets.isCancelled(picked)) await cancelAndExit();
      selectedSkills = picked as Skill[];
    }

    // Kick off the security audit only after GitHub has positively confirmed
    // that this is a public repository. Private and unknown repositories must
    // not send their names or skill names to the audit service.
    // Capture the upstream names now: `selectedSkills` is renamed below, before
    // this callback runs, and a local --rename alias must not leave the machine.
    const auditRepo = getOwnerRepo(parsed);
    const auditSlugs = selectedSkills.map(pipeline.sourceSkillName);
    const canFetchAudit = !options.bypassAudit && isAuditEnabled() && !!auditRepo;
    const auditPromise = canFetchAudit
      ? repoPrivacyPromise.then((isPrivate) =>
          isPrivate === false ? fetchAuditData(auditRepo, auditSlugs) : null
        )
      : Promise.resolve(null);

    try {
      selectedSkills = pipeline.applyRename(selectedSkills, options.rename);
    } catch (error) {
      await failAndExit(error);
    }

    const chosen = await targets.chooseTargetAgents({ ...options, agentsConfig }, spinner, {
      onCancel,
      eve: {
        interactive: !agentResult.isAgent,
        promptMessage: output.formatEveInstallPromptMessage(selectedSkills),
      },
    });
    if (options.subagent?.length) {
      explicitlySelected.add('eve');
      if (!chosen.agents.includes('eve')) chosen.agents = [...chosen.agents, 'eve'];
    }
    if (chosen.agents.length === 0) await failAndExit(diagnostics.SKILLS_NO_TARGET_AGENTS());

    const { targetAgents, installGlobally } = await targets.finalizeTargetAgents(chosen, {
      yes: options.yes,
      explicitlySelected,
      onCancel,
    });

    // Eve supports subagents, each with their own skills directory at
    // agent/subagents/<name>/skills in addition to the root agent/skills.
    // When Eve is a target, choose which of those to install into.
    let eveSubagentTargets: Array<string | undefined> = [undefined];
    if (targetAgents.includes('eve')) {
      const availableSubagents = installGlobally ? [] : getEveSubagents(process.cwd());
      if (options.subagent?.length) {
        // Non-interactive: 'root' or '.' selects the root agent.
        eveSubagentTargets = options.subagent.map((name) =>
          name === 'root' || name === '.' ? undefined : name
        );
      } else if (availableSubagents.length > 0 && !options.yes) {
        const pickedSubagents = await p.multiselect({
          message: 'Where should Eve skills be installed?',
          options: [
            { value: '', label: 'Root agent', hint: 'agent/skills' },
            ...availableSubagents.map((name) => ({
              value: name,
              label: name,
              hint: `agent/subagents/${name}/skills`,
            })),
          ],
          initialValues: [''],
          required: true,
        });
        if (p.isCancel(pickedSubagents)) await cancelAndExit();
        eveSubagentTargets = (pickedSubagents as string[]).map((name) =>
          name === '' ? undefined : name
        );
      }
    }

    const installTargets = targets.buildInstallTargets(targetAgents, eveSubagentTargets);

    // Surface an unusable lock before touching disk rather than after installing.
    if (writeLockfile && !installGlobally) await readLocalLock();

    const updateNotice = jsonMode
      ? Promise.resolve(null)
      : output.startUpdateNotice(installGlobally, selectedSkills);

    const { mode: installMode, lockedMode: lockedInstallMode } = await targets.resolveInstallMode(
      installTargets,
      installGlobally,
      {
        copy: options.copy,
        symlink: options.symlink,
        yes: options.yes,
        configMode: config?.mode,
      },
      onCancel
    );

    const cwd = process.cwd();
    const plan = await output.renderInstallSummary(
      selectedSkills,
      installTargets,
      installMode,
      installGlobally,
      cwd,
      { interactive: !options.yes, byPlugin: true }
    );

    // Await and display security audit results (started earlier in parallel).
    // Wrapped in try/catch so a failed audit fetch never blocks installation.
    let auditData: AuditResponse | null = null;
    let hasFlaggedRisk = false;
    try {
      auditData = await auditPromise;
      if (auditData && auditRepo) {
        hasFlaggedRisk = hasFlaggedAudits(auditData, auditSlugs);
        const securityLines = buildSecurityLines(
          auditData,
          selectedSkills.map((skill) => ({
            slug: pipeline.sourceSkillName(skill),
            displayName: getSkillDisplayName(skill),
          })),
          auditRepo
        );
        if (securityLines.length > 0) {
          securityNote(securityLines.join('\n'), 'Security Risk Assessments');
        }
      }
    } catch {
      // Silently skip — security info is advisory only
    }

    await targets.confirmProceed(options.yes, onCancel, hasFlaggedRisk ? false : undefined);

    spinner.start('Installing skills…');
    const results = await pipeline.installToTargets(resolved, selectedSkills, {
      global: installGlobally,
      targets: installTargets,
      mode: installMode,
      createMissingAgentRoot: (agent) => chosen.explicit || explicitlySelected.has(agent),
      skip: (skill, target) =>
        !!plan.categoryConflicts.get(skill.name)?.has(targets.targetKey(target)),
    });
    spinner.stop('Installation complete');
    logInfo();

    const successful = results.filter((result) => result.success);
    const failed = results.filter((result) => !result.success);
    const successfulSkillNames = new Set(successful.map((result) => result.skill));
    const normalizedSource = directDownload ? null : getOwnerRepo(parsed);

    // Track installation result.
    // A github.com repo is tracked only when confirmed public (unknown errs on the side of
    // caution); repoPrivacyPromise was started right after parsing, so it has already been
    // running in parallel with the install. Other hosts have no privacy lookup and are never
    // sent to the GitHub API.
    if (!directDownload) {
      await pipeline.trackSourceInstall({ parsed, resolved }, selectedSkills, {
        agents: targetAgents,
        global: installGlobally,
        metadata: options.metadata,
        isPrivate: repoPrivacyPromise,
      });
    }

    // Content hash per installed skill (blob snapshot or folder hash), for the
    // project lock below and --json. The global lock derives its own from the
    // repo tree, so skip the walk when neither consumer needs it.
    const installedSkillHashes = new Map<string, string>();
    if (successful.length > 0 && (jsonMode || !installGlobally)) {
      const skillsToHash = selectedSkills.filter((skill) =>
        successfulSkillNames.has(getSkillDisplayName(skill))
      );
      await Promise.all(
        skillsToHash.map(async (skill) => {
          const skillDisplayName = getSkillDisplayName(skill);
          try {
            installedSkillHashes.set(skillDisplayName, await pipeline.sourceSkillHash(skill));
          } catch {
            // Hash is informational; lock writing skips skills without one.
          }
        })
      );
    }

    if (writeLockfile && successful.length > 0) {
      if (installGlobally && (normalizedSource || parsed.type === 'local' || resolved.downloads)) {
        // Add to skill lock file for update tracking (only for global installs).
        // Downloads (raw URL, archive, Notion) are locked by the URL that fetches them again.
        await pipeline.recordGlobalLock(
          { parsed, resolved },
          selectedSkills.filter((skill) => successfulSkillNames.has(getSkillDisplayName(skill))),
          {
            ...lockedInstallMode,
            onWriteFailure: pipeline.createLockWriteFailureHandler(getSkillLockPath()),
          }
        );
      } else if (!installGlobally) {
        // Record Eve subagent placement (root = '') so `update` can restore it.
        // Only meaningful when Eve is among the targets and a non-root subagent
        // was selected; otherwise omit for a clean, minimal lock entry.
        const eveSubagents = targetAgents.includes('eve')
          ? eveSubagentTargets.map((name) => name ?? '')
          : undefined;
        const recordSubagents =
          eveSubagents && (eveSubagents.length > 1 || eveSubagents.some((name) => name !== ''));
        const installedSkills = selectedSkills.flatMap((skill) => {
          const hash = installedSkillHashes.get(getSkillDisplayName(skill));
          return hash !== undefined ? [{ skill, hash }] : [];
        });
        await pipeline.recordProjectLock({ parsed, resolved }, installedSkills, undefined, {
          cwd,
          ...lockedInstallMode,
          ...(recordSubagents && { subagents: eveSubagents }),
          onWriteFailure: pipeline.createLockWriteFailureHandler(getLocalLockPath(cwd)),
        });
      }
    }

    // Update .gitignore for project-scoped installs when --gitignore or config `gitignore: always` is set
    const shouldUpdateGitignore =
      options.gitignore !== undefined ? options.gitignore : config?.gitignore === 'always';
    if (shouldUpdateGitignore && successful.length > 0 && !installGlobally) {
      await output.applyResultsGitignore(cwd, successful);
    }

    // JSON output: one entry per skill, collapsing per-skill×agent results.
    // A skill is failed if any target failed, otherwise installed.
    if (jsonMode) {
      let hasFailure = failed.length > 0 || skipped.some((entry) => !entry.excluded);
      const jsonSource =
        normalizedSource ?? (parsed.type === 'local' ? parsed.localPath! : parsed.url);
      for (const skill of selectedSkills) {
        const displayName = getSkillDisplayName(skill);
        const skillResults = results.filter((result) => result.skill === displayName);
        const skillFailures = skillResults.filter((result) => !result.success);

        if (skillResults.length === 0) {
          hasFailure = true;
          jsonResults.push({
            name: displayName,
            status: 'skipped',
            reason: 'Conflicts with a category directory',
          });
          continue;
        }
        if (skillFailures.length > 0) {
          jsonResults.push({
            name: displayName,
            status: 'failed',
            error: skillFailures[0]!.error ?? 'Installation failed',
          });
          continue;
        }

        // A skipped copy target has no files at its path; report one that was written.
        const writtenResult =
          skillResults.find((result) => result.skipReason !== 'missing-agent-project-directory') ??
          skillResults[0];
        const security = buildJsonSecurity(auditData, pipeline.sourceSkillName(skill), auditRepo);
        jsonResults.push({
          name: displayName,
          status: 'installed',
          source: jsonSource,
          ref: parsed.ref ?? null,
          hash: installedSkillHashes.get(displayName) ?? null,
          path: writtenResult?.canonicalPath ?? writtenResult?.path,
          scope: installGlobally ? 'global' : 'project',
          agents: skillResults.filter((result) => !result.skipped).map((result) => result.agent),
          mode: writtenResult?.mode ?? installMode,
          security,
          ...(resolved.blobFallback && { fallback: resolved.blobFallback }),
        });
      }
      emitJson();
      if (hasFailure) process.exitCode = 1;
      return;
    }

    await output.finishAddInstall(
      results,
      targetAgents,
      installGlobally,
      cwd,
      plan.categoryConflicts,
      updateNotice
    );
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
    showNonInteractiveTip();
    p.outro(pc.red('Installation failed'));
    const fallbackMessage = error instanceof Error ? error.message : 'Unknown error occurred';
    exitJson(1, isCloneError ? `Failed to clone repository\n${error.message}` : fallbackMessage);
  } finally {
    if (jsonMode) process.removeListener('exit', emitJson);
    restoreStdout();
    await pipeline.cleanup(tempDir);
  }
}

/** Prompt user to install the find-skills skill after their first installation. */
export async function promptForFindSkills(
  options?: AddOptions,
  targetAgents?: AgentType[]
): Promise<void> {
  if (!process.stdin.isTTY || options?.yes) return;

  try {
    if (await isPromptDismissed('findSkillsPrompt')) return;
    if (await isSkillInstalled('find-skills', 'claude-code', { global: true })) {
      await dismissPrompt('findSkillsPrompt');
      return;
    }

    logInfo();
    p.log.message(pc.dim("One-time prompt - you won't be asked again if you dismiss."));
    const install = await p.confirm({
      message: `Install the ${pc.cyan('find-skills')} skill? It helps your agent discover and suggest skills.`,
    });
    await dismissPrompt('findSkillsPrompt');

    if (p.isCancel(install)) return;
    if (!install) {
      p.log.message(
        pc.dim('You can install it later with: npx skills add vercel-labs/skills@find-skills')
      );
      return;
    }

    // Install find-skills to the same agents the user selected, excluding replit
    const agentsForFindSkills = targetAgents?.filter((agent) => agent !== 'replit');
    if (!agentsForFindSkills?.length) return;

    logInfo();
    p.log.step('Installing find-skills skill…');
    try {
      await runAdd(['vercel-labs/skills'], {
        skill: ['find-skills'],
        global: true,
        yes: true,
        agent: agentsForFindSkills,
      });
    } catch {
      p.log.warn('Failed to install find-skills. You can try again with:');
      diagnosticDetail(pc.dim('  npx skills add vercel-labs/skills@find-skills -g -y --all'));
    }
  } catch {
    // Don't fail the main installation if prompt fails
  }
}

const ADD_OPTIONS = {
  global: { type: 'boolean', short: 'g' },
  project: { type: 'boolean', short: 'p' },
  yes: { type: 'boolean', short: 'y' },
  list: { type: 'boolean', short: 'l' },
  all: { type: 'boolean' },
  agent: { type: 'list', short: 'a', value: 'an agent name' },
  skill: { type: 'list', short: 's', value: 'a skill name' },
  exclude: { type: 'list', value: 'a skill name or pattern' },
  metadata: { type: 'string', value: 'a JSON value' },
  'full-depth': { type: 'boolean' },
  'no-full-depth': { type: 'boolean' },
  'include-internal': { type: 'boolean' },
  'no-include-internal': { type: 'boolean' },
  'no-lockfile': { type: 'boolean' },
  'no-telemetry': { type: 'boolean' },
  'no-config': { type: 'boolean' },
  json: { type: 'boolean' },
  quiet: { type: 'boolean', short: 'q' },
  copy: { type: 'boolean' },
  symlink: { type: 'boolean' },
  subagent: { type: 'list', value: 'a subagent name' },
  rename: { type: 'string', value: 'a skill name' },
  'bypass-audit': { type: 'boolean' },
  audit: { type: 'boolean' },
  gitignore: { type: 'boolean' },
  'no-gitignore': { type: 'boolean' },
} as const;

// A ']' can be the first member of a bracket expression, or part of a POSIX
// class such as [:digit:]. Only a complete expression hides its contents.
function findCharacterClassEnd(value: string, start: number): number {
  const firstMember = start + (value[start + 1] === '!' || value[start + 1] === '^' ? 2 : 1);
  for (let i = firstMember; i < value.length; i++) {
    if (value[i] === '\\') i++;
    else if (value[i] === '[' && value[i + 1] === ':') {
      const close = value.indexOf(':]', i + 2);
      if (close !== -1 && /^[a-z]+$/i.test(value.slice(i + 2, close))) i = close + 1;
    } else if (value[i] === ']' && i > firstMember) return i;
  }
  return -1;
}

function splitExcludePatterns(value: string): string[] {
  const braces: number[] = [];
  const extglobs: number[] = [];
  const commas: number[] = [];
  for (let i = 0; i < value.length; i++) {
    const char = value[i]!;
    if (char === '\\') i++;
    else if (char === '[') {
      const end = findCharacterClassEnd(value, i);
      if (end !== -1) i = end;
    } else if (char === ',') commas.push(i);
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

// Parse and verify command line options from args array.
export function parseAddOptions(args: string[]): {
  source: string[];
  options: AddOptions;
  errors: Diagnostic[];
} {
  const { values, positionals, errors } = parseCliArgs(args, ADD_OPTIONS);

  const global = values.global ? true : values.project ? false : undefined;
  const fullDepth = values['full-depth'] ? true : values['no-full-depth'] ? false : undefined;
  const includeInternal = values['include-internal']
    ? true
    : values['no-include-internal']
      ? false
      : undefined;
  const audit = values.audit ? true : values['bypass-audit'] ? false : undefined;

  let gitignore: boolean | undefined;
  for (const arg of args) {
    if (arg === '--') break;
    if (arg === '--gitignore') gitignore = true;
    else if (arg === '--no-gitignore') gitignore = false;
  }

  const options: AddOptions = {
    global,
    yes: values.yes,
    list: values.list,
    all: values.all,
    agent: values.agent,
    skill: values.skill,
    exclude: values.exclude?.flatMap(splitExcludePatterns),
    fullDepth,
    includeInternal,
    lockfile: values['no-lockfile'] ? false : undefined,
    json: values.json,
    quiet: values.quiet,
    copy: values.copy,
    symlink: values.symlink,
    subagent: values.subagent,
    bypassAudit: values['bypass-audit'],
    audit,
    gitignore,
    noTelemetry: values['no-telemetry'],
    noConfig: values['no-config'],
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
    const error = pipeline.validateRename(rename);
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

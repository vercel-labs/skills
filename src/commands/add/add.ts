import {
  p,
  isQuiet,
  isInClackFlow,
  withQuietOutput,
  withClackWarnings,
  logInfo,
  errorOutro,
  silentSpinner,
  startJsonOutput,
  diagnosticDetail,
  securityNote,
  agentDetectedNote,
} from '../../ui/prompts.ts';
import { pc } from '../../ui/color.ts';
import { kebabToTitle } from '../../ui/format.ts';
import { existsSync } from 'fs';
import { lstat, readdir } from 'fs/promises';
import { join } from 'path';
import {
  getOwnerRepo,
  hasGitHubRootFragmentRef,
  lookupGitHubRepo,
  mayHaveUnencodedRefSlash,
  parseAddSource,
  withCanonicalGitHubRepo,
} from '../../sources/parser.ts';
import { isMissingRefError } from '../../sources/git.ts';
import { searchMultiselect } from '../../ui/search-multiselect.ts';
import type { Diagnostic } from 'nostics';
import { diagnostics, formatError, gitCloneDiagnostics } from '../../diagnostics.ts';
import {
  filterSkillsForAdd,
  getSkillDisplayName,
  matchSkillExclusions,
  shouldInstallInternalSkills,
  splitExcludePatterns,
} from '../../skills/discovery.ts';
import { UNIVERSAL_AGENT_ID, agents, getSubagentAgents } from '../../agents/definitions.ts';
import { isSkillInstalled } from '../../agents/installer.ts';
import {
  buildJsonSecurity,
  buildSecurityLines,
  fetchAuditData,
  hasCriticalAudits,
  hasFlaggedAudits,
  isAuditEnabled,
  skillAuditUrl,
  sourceAuditBaseUrl,
  type AuditResponse,
} from '../../security/audit.ts';
import { sanitizeMetadata } from '../../skills/sanitize.ts';
import { detectAgent, getAgentType } from '../../agents/detect.ts';
import { getSkillLockPath, isPromptDismissed, dismissPrompt } from '../../lock/global.ts';
import { getLocalLockPath } from '../../lock/local.ts';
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
  /** Internal override for callers passing implicit `yes: true` (e.g. `promptForFindSkills`). */
  explicitYes?: boolean;
  skill?: string[];
  exclude?: string[];
  metadata?: string;
  list?: boolean;
  all?: boolean;
  fullDepth?: boolean;
  includeInternal?: boolean;
  lockfile?: boolean;
  copy?: boolean;
  symlink?: boolean;
  /** Eve subagent targets (`root`/`.` = root agent). Implies Eve. */
  subagent?: string[];
  json?: boolean;
  rename?: string;
  quiet?: boolean;
  bypassAudit?: boolean;
  audit?: boolean;
  gitignore?: boolean;
  noTelemetry?: boolean;
  noConfig?: boolean;
  config?: SkillsConfig;
}

function selectAddSkills(
  discovered: Skill[],
  requested: string[],
  exclusions: readonly string[] | undefined
) {
  const excluded = matchSkillExclusions(discovered, exclusions, (skill) => [
    getSkillDisplayName(skill),
  ]);
  const available = discovered.filter((skill) => !excluded.has(skill));
  const included = new Set<Skill>();
  const skipped: Array<{ name: string; excluded: boolean }> = [];
  for (const name of requested) {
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

async function findSymlinksInSkill(
  resolved: pipeline.ResolvedSkills,
  skill: Skill
): Promise<string[]> {
  const repoPath = (skill as Skill & { repoPath?: string }).repoPath;
  if (resolved.blobResult && typeof repoPath === 'string') {
    const dir = repoPath.includes('/') ? repoPath.slice(0, repoPath.lastIndexOf('/')) : '';
    const prefix = dir ? `${dir}/` : '';
    return resolved.blobResult.tree.tree
      .filter((entry) => entry.mode === '120000' && entry.path.startsWith(prefix))
      .map((entry) => entry.path.slice(prefix.length));
  }
  if (!skill.path) return [];
  const stat = await lstat(skill.path).catch(() => null);
  if (!stat) return [];
  if (stat.isSymbolicLink()) return ['.'];
  const links: string[] = [];
  const walk = async (dir: string, relPrefix: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        links.push(relPath);
      } else if (entry.isDirectory() && entry.name !== '.git') {
        await walk(join(dir, entry.name), relPath);
      }
    }
  };
  await walk(skill.path, '');
  return links;
}

function duplicateSkillDescriptions(
  resolved: pipeline.ResolvedSkills,
  discovered: Skill[],
  selected: Skill[]
): string[] {
  const selectedNames = new Set(selected.map(getSkillDisplayName));
  const byName = new Map<string, Skill[]>();
  for (const skill of discovered) {
    const name = getSkillDisplayName(skill);
    const list = byName.get(name) ?? [];
    list.push(skill);
    byName.set(name, list);
  }
  return [...byName.entries()]
    .filter(([name, skills]) => selectedNames.has(name) && skills.length > 1)
    .map(([name, skills]) => {
      const paths = skills.map(
        (skill) => pipeline.getSkillSourcePath(resolved, skill) ?? skill.path ?? '?'
      );
      return `${name}: ${paths.join(', ')}`;
    });
}

export async function runAdd(args: string[], inputOptions: AddOptions = {}): Promise<void> {
  if (inputOptions.quiet && !isQuiet()) return withQuietOutput(() => runAdd(args, inputOptions));
  if (!isInClackFlow()) return withClackWarnings(() => runAdd(args, inputOptions));

  const options: AddOptions = { ...inputOptions };
  const explicitYes = options.explicitYes ?? options.yes === true;
  const source = args[0];
  const jsonMode = options.json === true;
  let shownNonInteractiveTip = false;
  let tempDir: string | null = null;

  // JSON mode: reserve stdout for one JSON array; route progress/errors to stderr.
  const jsonResults: Array<Record<string, unknown>> = [];
  const emitJson = jsonMode ? startJsonOutput(jsonResults) : () => {};

  /** Emit one JSON array and exit in json mode (typed as `never` for TS control-flow narrowing). */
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

  const config = options.config;
  const agentsConfig = config?.agents;
  if (options.global === undefined && config?.scope !== undefined) {
    options.global = config.scope === 'global';
  }
  if (options.fullDepth === undefined && config?.fullDepth !== undefined) {
    options.fullDepth = config.fullDepth;
  }
  if (config?.exclude?.length || options.exclude?.length) {
    options.exclude = [...new Set([...(config?.exclude ?? []), ...(options.exclude ?? [])])];
  }
  const writeLockfile = options.lockfile ?? config?.lockfile ?? true;

  // Save CLI `--agent` values before defaults run so project installs know which missing dirs to create.
  const initialExplicitAgents =
    (options.global && options.all) || options.agent?.includes('*')
      ? []
      : ((options.agent as AgentType[] | undefined) ?? []);
  const explicitlySelected = new Set<AgentType>(initialExplicitAgents);
  if (options.subagent?.length) {
    for (const agent of getSubagentAgents()) explicitlySelected.add(agent);
  }

  if (options.all) {
    options.skill = ['*'];
    options.agent = ['*'];
    options.yes = true;
  }

  if (!options.agent && agentsConfig?.default?.length) {
    const allowedDefaults = agentsConfig.default.filter((agent) =>
      isAgentAllowed(agent, agentsConfig)
    );
    if (allowedDefaults.length === 0) await failAndExit(diagnostics.SKILLS_NO_TARGET_AGENTS());
    options.agent = [...allowedDefaults];
    for (const agent of allowedDefaults) explicitlySelected.add(agent as AgentType);
  }

  const agentResult = await detectAgent();
  if (agentResult.isAgent) {
    options.yes = true;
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

  // --json requires non-interactive flags; never prompt.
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

  // Fail fast on invalid --agent before fetching or prompting.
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

    // Start GitHub repo lookup early for privacy gating and canonical rename resolution.
    const repoInfoPromise = lookupGitHubRepo(parsed);
    const repoPrivacyPromise = repoInfoPromise.then((info) => (info ? info.private : null));

    if (parsed.skillFilter && !(options.skill ??= []).includes(parsed.skillFilter)) {
      options.skill.push(parsed.skillFilter);
    }

    if (parsed.type === 'well-known') {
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
        reportRateLimit: true,
        includeDuplicateNames: config?.duplicates === 'error' || undefined,
        selectBlobSkills: options.exclude?.length
          ? (candidates) => {
              snapshotSelection = select(candidates);
              return options.list ? [] : snapshotSelection.selected;
            }
          : undefined,
      },
      spinner
    );
    if (notionDownloads) resolved.downloads = notionDownloads;
    const { blobResult, skills: discoveredSkills } = resolved;
    const snapshot = blobResult ? snapshotSelection : undefined;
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

    // Record canonical repo name after GitHub renames.
    const canonicalParsed = withCanonicalGitHubRepo(parsed, (await repoInfoPromise)?.fullName);
    if (canonicalParsed !== parsed) {
      const previousRepo = getOwnerRepo(parsed)!;
      const currentRepo = getOwnerRepo(canonicalParsed)!;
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
          pluginNames: skill.pluginNames,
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
      // One entry per skill and plugin group; every entry shares the same skill value.
      const entries = selectedSkills
        .flatMap((skill) =>
          (skill.pluginNames?.length ? skill.pluginNames : [undefined]).map((group) => ({
            skill,
            group,
          }))
        )
        .sort(
          (a, b) =>
            Number(!a.group) - Number(!b.group) ||
            (a.group ?? '').localeCompare(b.group ?? '') ||
            getSkillDisplayName(a.skill).localeCompare(getSkillDisplayName(b.skill))
        );
      const hasPluginGroups = entries.some((entry) => entry.group);
      const items = entries.map(({ skill, group }) => ({
        value: skill,
        label: getSkillDisplayName(skill),
        group: hasPluginGroups ? (group ? kebabToTitle(group) : 'Other') : undefined,
        detail: skill.description,
      }));

      const picked = await searchMultiselect({
        message: 'Select skills to install',
        items,
        required: true,
        maxVisible: 20,
        searchable: true,
        showDetail: true,
        showSelectedSummary: false,
        selectGroups: hasPluginGroups,
        selectAll: true,
      });
      if (targets.isCancelled(picked)) await cancelAndExit();
      selectedSkills = picked as Skill[];
    }

    if (config?.duplicates === 'error') {
      const duplicates = duplicateSkillDescriptions(resolved, discoveredSkills, selectedSkills);
      if (duplicates.length > 0) {
        await failAndExit(diagnostics.SKILLS_DUPLICATE_SKILL_NAME({ skills: duplicates }));
      }
    }

    if (config?.symlinks === 'reject') {
      const foundLinks: string[] = [];
      for (const skill of selectedSkills) {
        for (const linkPath of await findSymlinksInSkill(resolved, skill)) {
          foundLinks.push(`${getSkillDisplayName(skill)}: ${linkPath}`);
        }
      }
      if (foundLinks.length > 0) {
        await failAndExit(diagnostics.SKILLS_SKILL_CONTAINS_SYMLINKS({ links: foundLinks }));
      }
    }

    // Run security audit only for confirmed-public GitHub repos, using upstream skill names (never local --rename aliases).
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
      projectExclusive: {
        interactive: !agentResult.isAgent,
        formatPromptMessage: (agent) =>
          output.formatProjectExclusivePromptMessage(agent, selectedSkills),
      },
    });
    if (chosen.agents.length === 0 && !options.subagent?.length) {
      await failAndExit(diagnostics.SKILLS_NO_TARGET_AGENTS());
    }

    const { targetAgents, installTargets, installGlobally } = await targets.finalizeTargetAgents(
      chosen,
      {
        yes: options.yes,
        subagent: options.subagent,
        explicitlySelected,
        onCancel,
      }
    );
    pipeline.checkInstallNames(
      selectedSkills.map(getSkillDisplayName),
      writeLockfile ? await pipeline.lockedSkillNames(installGlobally) : []
    );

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
      selectedSkills.map((skill) => ({
        name: skill.name,
        pluginName: skill.pluginNames?.[0],
      })),
      installTargets,
      installMode,
      installGlobally,
      cwd,
      { interactive: !options.yes, byPlugin: true }
    );

    // Audit fetch failures fail open; critical findings block non-interactive runs without explicit -y.
    let auditData: AuditResponse | null = null;
    let hasFlaggedRisk = false;
    let criticalSkills: Skill[] = [];
    try {
      auditData = await auditPromise;
      if (canFetchAudit && (await repoInfoPromise)?.private === null) {
        p.log.warn(formatError(diagnostics.SKILLS_AUDIT_SKIPPED({ source: auditRepo })));
      }
      if (auditData && auditRepo) {
        hasFlaggedRisk = hasFlaggedAudits(auditData, auditSlugs);
        criticalSkills = selectedSkills.filter((skill) =>
          hasCriticalAudits(auditData, [pipeline.sourceSkillName(skill)])
        );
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

    const canPrompt = !options.yes && Boolean(process.stdin.isTTY);
    if (criticalSkills.length > 0 && auditRepo && !canPrompt && !explicitYes) {
      const url =
        criticalSkills.length === 1
          ? skillAuditUrl(auditRepo, pipeline.sourceSkillName(criticalSkills[0]!))
          : sourceAuditBaseUrl(auditRepo);
      await failAndExit(
        diagnostics.SKILLS_AUDIT_BLOCKED({
          skills: criticalSkills.map((skill) => sanitizeMetadata(getSkillDisplayName(skill))),
          url,
        })
      );
    }

    await targets.confirmProceed(
      options.yes,
      onCancel,
      hasFlaggedRisk ? false : undefined,
      output.formatConfirmProceedMessage(plan, hasFlaggedRisk)
    );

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

    const successful = results.filter((result) => result.success);
    const failed = results.filter((result) => !result.success);
    const successfulSkillNames = new Set(successful.map((result) => result.skill));
    const normalizedSource = directDownload ? null : getOwnerRepo(parsed);

    // Send telemetry for confirmed-public github.com repos (non-github.com hosts skip GitHub lookup).
    if (!directDownload) {
      await pipeline.trackSourceInstall({ parsed, resolved }, selectedSkills, {
        agents: targetAgents,
        global: installGlobally,
        metadata: options.metadata,
        isPrivate: repoPrivacyPromise,
      });
    }

    // Skip folder hashing when neither project lock nor --json needs it.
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
        await pipeline.recordGlobalLock(
          { parsed, resolved },
          selectedSkills.filter((skill) => successfulSkillNames.has(getSkillDisplayName(skill))),
          {
            ...lockedInstallMode,
            onWriteFailure: pipeline.createLockWriteFailureHandler(getSkillLockPath()),
          }
        );
      } else if (!installGlobally) {
        const installedSkills = selectedSkills.flatMap((skill) => {
          const skillDisplayName = getSkillDisplayName(skill);
          const hash = installedSkillHashes.get(skillDisplayName);
          return hash !== undefined
            ? [{ skill, hash, ...pipeline.lockedSubagents(successful, skillDisplayName) }]
            : [];
        });
        await pipeline.recordProjectLock({ parsed, resolved }, installedSkills, undefined, {
          cwd,
          ...lockedInstallMode,
          onWriteFailure: pipeline.createLockWriteFailureHandler(getLocalLockPath(cwd)),
        });
      }
    }

    const shouldUpdateGitignore =
      options.gitignore !== undefined ? options.gitignore : config?.gitignore === 'always';
    if (shouldUpdateGitignore && successful.length > 0 && !installGlobally) {
      await output.applyResultsGitignore(cwd, successful);
    }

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
    let missingRefHint = '';
    if (
      source &&
      diagnostics.SKILLS_GIT_CLONE_FAILED.is(error) &&
      isMissingRefError(error.message)
    ) {
      if (hasGitHubRootFragmentRef(source)) {
        missingRefHint =
          'The URL fragment was treated as a Git ref. If you copied a README link, remove the #... part.';
      } else if (mayHaveUnencodedRefSlash(source)) {
        missingRefHint =
          'Only the first path segment after /tree/ was treated as the Git ref. If the branch or tag name contains slashes, write each one as %2F, for example /tree/feature%2Flogin.';
      }
    }
    if (isCloneError) {
      p.log.error(pc.red('Failed to clone repository'));
      const detailLines = formatError(error)
        .split('\n')
        .map((line) => pc.dim(line));
      if (missingRefHint) detailLines.push(pc.dim(missingRefHint));
      diagnosticDetail(detailLines.join('\n'));
    } else {
      p.log.error(error instanceof Error ? formatError(error) : 'Unknown error occurred');
    }
    showNonInteractiveTip();
    p.outro(pc.red('Installation failed'));
    const fallbackMessage = error instanceof Error ? error.message : 'Unknown error occurred';
    exitJson(
      1,
      isCloneError
        ? `Failed to clone repository\n${error.message}${missingRefHint ? `\n${missingRefHint}` : ''}`
        : fallbackMessage
    );
  } finally {
    emitJson();
    await pipeline.cleanup(tempDir);
  }
}

export async function promptForFindSkills(
  options?: AddOptions,
  targetAgents?: AgentType[]
): Promise<void> {
  if (!process.stdin.isTTY || options?.yes) return;

  try {
    if (await isPromptDismissed('findSkillsPrompt')) return;
    const findSkillsCheckAgents = [...new Set([UNIVERSAL_AGENT_ID, ...(targetAgents ?? [])])];
    const hasFindSkills = (
      await Promise.all(
        findSkillsCheckAgents.map((agent) =>
          isSkillInstalled('find-skills', agent, { global: true })
        )
      )
    ).some(Boolean);
    if (hasFindSkills) {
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

    const agentsForFindSkills = targetAgents?.filter(
      (agent) => !agents[agent].excludeFromFindSkills
    );
    if (!agentsForFindSkills?.length) return;

    logInfo();
    p.log.step('Installing find-skills skill…');
    try {
      await runAdd(['vercel-labs/skills'], {
        skill: ['find-skills'],
        global: true,
        yes: true,
        explicitYes: false,
        bypassAudit: options?.bypassAudit,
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

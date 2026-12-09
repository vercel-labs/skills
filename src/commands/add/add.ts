import * as ui from '../../ui/prompts.ts';
import { pc } from '../../ui/color.ts';
import { kebabToTitle } from '../../ui/format.ts';
import { existsSync } from 'fs';
import * as parser from '../../sources/parser.ts';
import { searchMultiselect } from '../../ui/search-multiselect.ts';
import type { Diagnostic } from 'nostics';
import { diagnostics, formatError, gitCloneDiagnostics } from '../../diagnostics.ts';
import * as disc from '../../skills/discovery.ts';
import { isSkillInstalled } from '../../agents/installer.ts';
import { getEveSubagents } from '../../agents/definitions.ts';
import * as audit from '../../security/audit.ts';
import { detectAgent, getAgentType } from '../../agents/detect.ts';
import { getSkillLockPath, isPromptDismissed, dismissPrompt } from '../../lock/global.ts';
import { getLocalLockPath, readLocalLock } from '../../lock/local.ts';
import type { Skill as S, AgentType as A } from '../../types.ts';
import { parseCliArgs } from '../args.ts';
import { isAgentAllowed } from '../../api/config.ts';
import type { SkillsConfig } from '../../api/types.ts';
import * as notion from '../notion-test.ts';
import * as T from './targets.ts';
import * as P from './pipeline.ts';
import { handleWellKnownSkills } from './well-known.ts';
import * as O from './output.ts';

export interface AddOptions {
  global?: boolean;
  agent?: string[];
  yes?: boolean;
  skill?: string[];
  metadata?: string;
  list?: boolean;
  all?: boolean;
  fullDepth?: boolean;
  includeInternal?: boolean;
  lockfile?: boolean;
  copy?: boolean;
  symlink?: boolean;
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
export async function runAdd(args: string[], o: AddOptions = {}): Promise<void> {
  if (o.quiet && !ui.isQuiet()) return ui.withQuietOutput(() => runAdd(args, o));
  const [source, jsonMode] = [args[0], o.json === true];
  const st = { tip: false, sup: false, em: false };
  let tempDir: string | null = null;
  const jsonResults: Array<Record<string, unknown>> = [];
  const origWrite = process.stdout.write;
  if (jsonMode) {
    process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
    st.sup = true;
  }
  const restoreOut = () => {
    if (st.sup) {
      process.stdout.write = origWrite;
      st.sup = false;
    }
  };
  const emitJson = () => {
    if (!jsonMode || st.em) return;
    st.em = true;
    restoreOut();
    console.log(JSON.stringify(jsonResults, null, 2));
  };
  const exitJson: (code: number, msg?: string) => never = (code, msg) => {
    if (jsonMode) {
      if (msg !== undefined) console.error(msg);
      if (code !== 0 && !jsonResults.length)
        jsonResults.push({ status: 'failed', error: msg ?? 'Installation failed' });
      emitJson();
    }
    process.exit(code);
  };
  if (jsonMode) process.once('exit', emitJson);
  const fail = async (err: unknown, outro = false): Promise<never> => {
    if (outro) ui.errorOutro(pc.red(formatError(err)));
    else ui.p.log.error(formatError(err));
    await P.cleanup(tempDir);
    exitJson(1, P.errMsg(err));
  };
  const showTip = () => {
    const tip = 'Tip: use the --yes (-y) and --global (-g) flags to install without prompts.';
    if (!st.tip) ui.p.log.message(pc.dim(tip));
    st.tip = true;
  };
  if (!source) {
    if (o.quiet) {
      const e = formatError(diagnostics.SKILLS_MISSING_ARGUMENT({ name: 'source' }));
      if (!jsonMode) ui.p.log.error(e);
      exitJson(1, e);
    }
    const banner = `${pc.bgRed(pc.white(pc.bold(' ERROR ')))} ${pc.red('Missing required argument: source')}`;
    const usage = `    ${pc.cyan('npx skills add')} ${pc.yellow('<source>')} ${pc.dim('[options]')}`;
    const ex = `    ${pc.cyan('npx skills add')} ${pc.yellow('vercel-labs/agent-skills')}`;
    for (const l of ['', banner, '', pc.dim('  Usage:'), usage, '', pc.dim('  Example:'), ex, ''])
      ui.logInfo(l);
    exitJson(1, 'Missing required argument: source');
  }
  const [cfg, agentsCfg] = [o.config, o.config?.agents];
  if (o.global === undefined && cfg?.scope !== undefined) o.global = cfg.scope === 'global';
  if (o.fullDepth === undefined && cfg?.fullDepth !== undefined) o.fullDepth = cfg.fullDepth;
  const writeLock = o.lockfile ?? cfg?.lockfile ?? true;
  const initExp =
    (o.global && o.all) || o.agent?.includes('*') ? [] : ((o.agent as A[] | undefined) ?? []);
  const explicit = new Set<A>(initExp);
  if (o.all) Object.assign(o, { skill: ['*'], agent: ['*'], yes: true });
  if (!o.agent && agentsCfg?.default?.length) {
    const allowed = agentsCfg.default.filter((a) => isAgentAllowed(a, agentsCfg));
    if (!allowed.length) await fail(diagnostics.SKILLS_NO_TARGET_AGENTS());
    o.agent = [...allowed];
    for (const a of allowed) explicit.add(a as A);
  }
  const agentRes = await detectAgent();
  if (agentRes.isAgent) {
    o.yes = true;
    const mapped = !o.agent?.length ? getAgentType(agentRes.agent.name) : null;
    if (mapped) {
      const auto = T.ensureUniversalAgents([mapped]);
      o.agent = agentsCfg ? auto.filter((a) => isAgentAllowed(a, agentsCfg)) : auto;
    }
  }
  if (o.quiet && (o.json || o.list)) {
    const expected = `used without ${o.json ? '--json' : '--list'}`;
    const err = formatError(
      diagnostics.SKILLS_INVALID_OPTION_VALUE({ option: '--quiet', expected })
    );
    if (!jsonMode) ui.p.log.error(err);
    exitJson(1, err);
  }
  if (jsonMode && !o.yes)
    exitJson(1, 'The --json flag requires --yes (or --all) to run non-interactively.');
  if (jsonMode && o.list) exitJson(1, 'The --json flag cannot be combined with --list.');
  ui.logInfo();
  if (agentRes.isAgent) ui.agentDetectedNote(agentRes.agent.name, 'installing');
  else {
    ui.p.intro(pc.bgCyan(pc.black(' skills ')));
    if (!process.stdin.isTTY) showTip();
  }
  if (o.agent && !o.agent.includes('*')) {
    const err = T.validateRequestedAgents(o.agent, agentsCfg);
    if (err) await fail(err);
  }
  try {
    let effSource = source;
    let notionLabel: string | null = null;
    let notionDownloads: P.DownloadRoot[] | undefined;
    const notionPageId = notion.parseNotionSkillUrl(source);
    if (notion.isNotionSource(source) || notionPageId) {
      const prep = notionPageId
        ? await notion.prepareNotionSkillSource(notionPageId)
        : await notion.prepareNotionPackSource(o);
      if (!prep) return;
      [effSource, tempDir] = [prep.rootDir, prep.tempDir];
      [notionDownloads, o.skill] = [prep.downloads, ['*']];
      const nPack = 'packCount' in prep ? prep.packCount : null;
      notionLabel =
        nPack !== null ? `${nPack} selected Notion pack${nPack === 1 ? '' : 's'}` : 'Notion page';
    }
    const spinner = jsonMode ? ui.silentSpinner : ui.p.spinner();
    spinner.start('Parsing source…');
    let parsed = parser.parseAddSource(effSource);
    let directDl = parsed.type === 'download' || notionLabel !== null;
    const baseSrc = parsed.type === 'local' ? parsed.localPath! : parsed.url;
    const refP = parsed.ref ? ` @ ${pc.yellow(parsed.ref)}` : '';
    const subP = parsed.subpath ? ` (${parsed.subpath})` : '';
    const fltP = parsed.skillFilter ? ` ${pc.dim('@')}${pc.cyan(parsed.skillFilter)}` : '';
    spinner.stop(`Source: ${notionLabel ?? `${baseSrc}${refP}${subP}${fltP}`}`);
    const repoInfoP = parser.lookupGitHubRepo(parsed);
    const isPrivate = repoInfoP.then((i) => (i ? i.private : null));
    if (parsed.skillFilter && !(o.skill ??= []).includes(parsed.skillFilter))
      o.skill.push(parsed.skillFilter);
    if (parsed.type === 'well-known') {
      if (jsonMode) exitJson(1, '--json is not yet supported for well-known skill sources.');
      const installedTo = await handleWellKnownSkills(source, parsed.url, o, spinner, explicit);
      if (installedTo) return void (await promptForFindSkills(o, installedTo));
      directDl = true;
    }
    const autoInt =
      P.includesNamedInternalSkills(o.skill) ||
      disc.shouldInstallInternalSkills() ||
      cfg?.includeInternal === true;
    const includeInternal = o.includeInternal ?? autoInt;
    if (parsed.type === 'local') {
      spinner.start('Validating local path…');
      if (!existsSync(parsed.localPath!)) {
        spinner.stop(pc.red('Path not found'));
        await fail(diagnostics.SKILLS_LOCAL_PATH_NOT_FOUND({ path: parsed.localPath! }), true);
      }
      spinner.stop('Local path validated');
    }
    const rOpts = {
      includeInternal,
      fullDepth: o.fullDepth,
      requestedSkills: o.skill,
      cliSkillPatterns: true,
    };
    const resolved = await P.resolveSkills(parsed, rOpts, spinner);
    if (notionDownloads) resolved.downloads = notionDownloads;
    const { skills, blobResult } = resolved;
    tempDir = resolved.tempDir ?? tempDir;
    if (!skills.length) {
      spinner.stop(pc.red('No skills found'));
      await fail(diagnostics.SKILLS_NO_VALID_SKILLS(), true);
    }
    if (!blobResult)
      spinner.stop(`Found ${pc.green(skills.length)} skill${skills.length > 1 ? 's' : ''}`);
    const canon = parser.withCanonicalGitHubRepo(parsed, (await repoInfoP)?.fullName);
    if (canon !== parsed) {
      const [from, to] = [parser.getOwnerRepo(parsed)!, parser.getOwnerRepo(canon)!];
      if (from.toLowerCase() !== to.toLowerCase())
        ui.p.log.info(`${pc.cyan(from)} has moved to ${pc.cyan(to)}`);
      parsed = canon;
    }
    if (o.list) {
      const toR = (s: S) => ({
        label: disc.getSkillDisplayName(s),
        description: s.description,
        pluginName: s.pluginName,
      });
      O.showSkillList(skills.map(toR), 'Use --skill <name> to install specific skills');
      await P.cleanup(tempDir);
      exitJson(0);
    }
    const onCancel = () => P.cleanup(tempDir);
    const cancel = async (): Promise<never> => {
      await onCancel();
      T.exitInstallationCancelled();
    };
    let selected: S[];
    if (o.skill?.includes('*') || (!o.skill?.length && (skills.length === 1 || o.yes))) {
      selected = skills;
      const auto = skills.map((s) => ({
        label: disc.getSkillDisplayName(s),
        description: s.description,
      }));
      O.logAutoSelectedSkills(auto);
    } else if (o.skill?.length) {
      selected = disc.filterSkillsForAdd(skills, o.skill);
      if (jsonMode) {
        for (const name of o.skill) {
          const hit = disc.filterSkillsForAdd(skills, [name]).length;
          if (!hit)
            jsonResults.push({
              name,
              status: 'skipped',
              reason: 'No matching skill found in source',
            });
        }
      }
      if (!selected.length) {
        const available = skills.map(disc.getSkillDisplayName);
        await fail(diagnostics.SKILLS_NO_MATCHING_SKILLS({ requested: o.skill, available }));
      }
      const selNames = selected.map((s) => pc.cyan(disc.getSkillDisplayName(s))).join(', ');
      ui.p.log.info(
        `Selected ${selected.length} skill${selected.length !== 1 ? 's' : ''}: ${selNames}`
      );
    } else {
      const cmp = (a: S, b: S) =>
        Number(!a.pluginName) - Number(!b.pluginName) ||
        (a.pluginName ?? '').localeCompare(b.pluginName ?? '') ||
        disc.getSkillDisplayName(a).localeCompare(disc.getSkillDisplayName(b));
      const sorted = [...skills].sort(cmp);
      const hasGroups = sorted.some((s) => s.pluginName);
      const grpFor = (s: S) =>
        hasGroups ? (s.pluginName ? kebabToTitle(s.pluginName) : 'Other') : undefined;
      const toI = (s: S) => ({
        value: s,
        label: disc.getSkillDisplayName(s),
        group: grpFor(s),
        detail: s.description,
      });
      const items = sorted.map(toI);
      const message = hasGroups
        ? `Select skills to install ${pc.dim('(space to toggle)')}`
        : 'Select skills to install';
      const msBase = { message, items, required: true, maxVisible: 20, searchable: !hasGroups };
      const msExt = {
        showDetail: true,
        showSelectedSummary: false,
        selectGroups: hasGroups,
        selectAll: true,
      };
      const picked = await searchMultiselect({ ...msBase, ...msExt });
      if (T.isCancelled(picked)) await cancel();
      selected = picked as S[];
    }
    const [auditRepo, auditSlugs] = [parser.getOwnerRepo(parsed), selected.map(P.sourceSkillName)];
    const canAudit = !o.bypassAudit && audit.isAuditEnabled() && !!auditRepo;
    const fetchAudit = (priv: boolean | null) =>
      priv === false ? audit.fetchAuditData(auditRepo!, auditSlugs) : null;
    const auditP = canAudit ? isPrivate.then(fetchAudit) : Promise.resolve(null);
    try {
      selected = P.applyRename(selected, o.rename);
    } catch (err) {
      await fail(err);
    }
    const eve = {
      interactive: !agentRes.isAgent,
      promptMessage: O.formatEveInstallPromptMessage(selected),
    };
    const chosen = await T.chooseTargetAgents({ ...o, agentsConfig: agentsCfg }, spinner, {
      onCancel,
      eve,
    });
    if (o.subagent?.length) {
      explicit.add('eve');
      if (!chosen.agents.includes('eve')) chosen.agents = [...chosen.agents, 'eve'];
    }
    if (!chosen.agents.length) await fail(diagnostics.SKILLS_NO_TARGET_AGENTS());
    const finO = { yes: o.yes, explicitlySelected: explicit, onCancel };
    const { targetAgents: agents, installGlobally: global } = await T.finalizeTargetAgents(
      chosen,
      finO
    );
    let eveSubs: Array<string | undefined> = [undefined];
    if (agents.includes('eve')) {
      const avail = global ? [] : getEveSubagents(process.cwd());
      if (o.subagent?.length)
        eveSubs = o.subagent.map((s) => (s === 'root' || s === '.' ? undefined : s));
      else if (avail.length && !o.yes) {
        const toSub = (n: string) => ({ value: n, label: n, hint: `agent/subagents/${n}/skills` });
        const options = [
          { value: '', label: 'Root agent', hint: 'agent/skills' },
          ...avail.map(toSub),
        ];
        const msO = {
          message: 'Where should Eve skills be installed?',
          options,
          initialValues: [''],
          required: true,
        };
        const picked = await ui.p.multiselect(msO);
        if (ui.p.isCancel(picked)) await cancel();
        eveSubs = (picked as string[]).map((s) => (s === '' ? undefined : s));
      }
    }
    const targets = T.buildInstallTargets(agents, eveSubs);
    if (writeLock && !global) await readLocalLock();
    const updateNotice = jsonMode ? Promise.resolve(null) : O.startUpdateNotice(global, selected);
    const modeO = { copy: o.copy, symlink: o.symlink, yes: o.yes, cfgMode: cfg?.mode };
    const { mode, lockedMode } = await T.resolveInstallMode(targets, global, modeO, onCancel);
    const cwd = process.cwd();
    const sumO = { interactive: !o.yes, byPlugin: true };
    const plan = await O.renderInstallSummary(selected, targets, mode, global, cwd, sumO);
    let auditData: audit.AuditResponse | null = null,
      flagged = false;
    try {
      auditData = await auditP;
      if (auditData && auditRepo) {
        flagged = audit.hasFlaggedAudits(auditData, auditSlugs);
        const toRow = (s: S) => ({
          slug: P.sourceSkillName(s),
          displayName: disc.getSkillDisplayName(s),
        });
        const sec = audit.buildSecurityLines(auditData, selected.map(toRow), auditRepo);
        if (sec.length) ui.securityNote(sec.join('\n'), 'Security Risk Assessments');
      }
    } catch {}
    await T.confirmProceed(o.yes, onCancel, flagged ? false : undefined);
    spinner.start('Installing skills…');
    const createMissingAgentRoot = (a: A) => chosen.explicit || explicit.has(a);
    const skip = (s: S, t: T.InstallTarget) =>
      !!plan.categoryConflicts.get(s.name)?.has(T.targetKey(t));
    const pl = { global, targets, mode, createMissingAgentRoot, skip };
    const results = await P.installToTargets(resolved, selected, pl);
    spinner.stop('Installation complete');
    ui.logInfo();
    const ok = results.filter((r) => r.success);
    const failed = results.filter((r) => !r.success);
    const okNames = new Set(ok.map((r) => r.skill));
    const normSrc = directDl ? null : parser.getOwnerRepo(parsed);
    if (!directDl) {
      const trackO = { agents, global, metadata: o.metadata, isPrivate };
      await P.trackSourceInstall({ parsed, resolved }, selected, trackO);
    }
    const hashes = new Map<string, string>();
    if (ok.length && (jsonMode || !global)) {
      for (const s of selected) {
        const name = disc.getSkillDisplayName(s);
        if (!okNames.has(name)) continue;
        const h = await P.sourceSkillHash(s).catch(() => undefined);
        if (h !== undefined) hashes.set(name, h);
      }
    }
    if (writeLock && ok.length) {
      if (global && (normSrc || parsed.type === 'local' || resolved.downloads)) {
        const list = selected.filter((s) => okNames.has(disc.getSkillDisplayName(s)));
        const onWriteFailure = P.lockFail(getSkillLockPath());
        await P.recordGlobalLock({ parsed, resolved }, list, { ...lockedMode, onWriteFailure });
      } else if (!global) {
        const subs = agents.includes('eve') ? eveSubs.map((s) => s ?? '') : undefined;
        const recSubs = subs && (subs.length > 1 || subs.some((s) => s !== ''));
        const toInst = (skill: S) => {
          const hash = hashes.get(disc.getSkillDisplayName(skill));
          return hash !== undefined ? [{ skill, hash }] : [];
        };
        const onWriteFailure = P.lockFail(getLocalLockPath(cwd));
        const lockO = { cwd, ...lockedMode, ...(recSubs && { subagents: subs }), onWriteFailure };
        await P.recordProjectLock({ parsed, resolved }, selected.flatMap(toInst), undefined, lockO);
      }
    }
    const doGi = o.gitignore !== undefined ? o.gitignore : cfg?.gitignore === 'always';
    if (doGi && ok.length && !global) await O.applyResultsGitignore(cwd, ok);
    if (jsonMode) {
      const jsonSrc = normSrc ?? (parsed.type === 'local' ? parsed.localPath! : parsed.url);
      for (const s of selected) {
        const name = disc.getSkillDisplayName(s);
        const list = results.filter((r) => r.skill === name);
        const fails = list.filter((r) => !r.success);
        if (!list.length) {
          jsonResults.push({
            name,
            status: 'skipped',
            reason: 'Conflicts with a category directory',
          });
          continue;
        }
        if (fails.length) {
          jsonResults.push({
            name,
            status: 'failed',
            error: fails[0]!.error ?? 'Installation failed',
          });
          continue;
        }
        const w = list.find((r) => r.skipReason !== 'missing-agent-project-directory') ?? list[0];
        const security = audit.buildJsonSecurity(auditData, P.sourceSkillName(s), auditRepo);
        const [path, scope] = [w?.canonicalPath ?? w?.path, global ? 'global' : 'project'];
        const okA = list.filter((r) => !r.skipped).map((r) => r.agent);
        const hash = hashes.get(name) ?? null;
        const base = { name, status: 'installed', source: jsonSrc, ref: parsed.ref ?? null, hash };
        const rest = { path, scope, agents: okA, mode: w?.mode ?? mode, security };
        const fb = resolved.blobFallback ? { fallback: resolved.blobFallback } : {};
        jsonResults.push({ ...base, ...rest, ...fb });
      }
      emitJson();
      if (failed.length || jsonResults.some((r) => r.status === 'skipped')) process.exitCode = 1;
      return;
    }
    await O.finishAddInstall(results, agents, global, cwd, plan.categoryConflicts, updateNotice);
    await promptForFindSkills(o, agents);
  } catch (error) {
    const isClone = gitCloneDiagnostics.is(error);
    if (isClone) {
      ui.p.log.error(pc.red('Failed to clone repository'));
      for (const line of formatError(error).split('\n')) ui.diagnosticDetail(pc.dim(line));
    } else ui.p.log.error(error instanceof Error ? formatError(error) : 'Unknown error occurred');
    showTip();
    ui.p.outro(pc.red('Installation failed'));
    const fallback = error instanceof Error ? error.message : 'Unknown error occurred';
    exitJson(1, isClone ? `Failed to clone repository\n${error.message}` : fallback);
  } finally {
    if (jsonMode) process.removeListener('exit', emitJson);
    restoreOut();
    await P.cleanup(tempDir);
  }
}
export async function promptForFindSkills(options?: AddOptions, targetAgents?: A[]): Promise<void> {
  if (!process.stdin.isTTY || options?.yes) return;
  try {
    if (await isPromptDismissed('findSkillsPrompt')) return;
    if (await isSkillInstalled('find-skills', 'claude-code', { global: true })) {
      return void (await dismissPrompt('findSkillsPrompt'));
    }
    ui.logInfo();
    ui.p.log.message(pc.dim("One-time prompt - you won't be asked again if you dismiss."));
    const message = `Install the ${pc.cyan('find-skills')} skill? It helps your agent discover and suggest skills.`;
    const install = await ui.p.confirm({ message });
    await dismissPrompt('findSkillsPrompt');
    if (ui.p.isCancel(install)) return;
    if (!install) {
      const later = 'You can install it later with: npx skills add vercel-labs/skills@find-skills';
      return void ui.p.log.message(pc.dim(later));
    }
    const agent = targetAgents?.filter((a) => a !== 'replit');
    if (!agent?.length) return;
    ui.logInfo();
    ui.p.log.step('Installing find-skills skill…');
    const fsO = { skill: ['find-skills'], global: true, yes: true, agent };
    try {
      await runAdd(['vercel-labs/skills'], fsO);
    } catch {
      ui.p.log.warn('Failed to install find-skills. You can try again with:');
      ui.diagnosticDetail(pc.dim('  npx skills add vercel-labs/skills@find-skills -g -y --all'));
    }
  } catch {}
}
const ADD_BOOLS =
  'global:g project:p yes:y list:l all full-depth no-full-depth include-internal no-include-internal no-lockfile no-telemetry no-config json quiet:q copy symlink bypass-audit audit gitignore no-gitignore';
const ADD_EXTRA =
  'agent|l|a|an agent name;skill|l|s|a skill name;subagent|l||a subagent name;metadata|s||a JSON value;rename|s||a skill name';
const ADD_OPTIONS = P.optFlags(ADD_BOOLS, ADD_EXTRA);
const ADD_MAP =
  'yes list all agent skill json quiet copy symlink subagent no-lockfile:!lockfile bypass-audit:bypassAudit no-telemetry:noTelemetry no-config:noConfig';
export function parseAddOptions(args: string[]): {
  source: string[];
  options: AddOptions;
  errors: Diagnostic[];
} {
  const { values: v, positionals, errors } = parseCliArgs(args, ADD_OPTIONS);
  let gitignore: boolean | undefined;
  for (const arg of args) {
    if (arg === '--') break;
    if (arg === '--gitignore') gitignore = true;
    else if (arg === '--no-gitignore') gitignore = false;
  }
  const tri = (on: string, off: string) => (v[on] ? true : v[off] ? false : undefined);
  const options: AddOptions = { ...P.mapFlags(v, ADD_MAP), gitignore };
  options.global = tri('global', 'project');
  options.fullDepth = tri('full-depth', 'no-full-depth');
  options.includeInternal = tri('include-internal', 'no-include-internal');
  options.audit = tri('audit', 'bypass-audit');
  const rename = (v.rename as string[] | undefined)?.at(-1);
  if (rename !== undefined) {
    const err = P.validateRename(rename);
    if (err) errors.push(err);
    else options.rename = rename;
  }
  const metadata = (v.metadata as string[] | undefined)?.at(-1);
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

import { p, isQuiet, logInfo, diagnosticDetail, confirmationNote } from '../../ui/prompts.ts';
import { pc } from '../../ui/color.ts';
import { basename } from 'path';
import { formatList, kebabToTitle, shortenPath } from '../../ui/format.ts';
import { stripTerminalEscapes } from '../../skills/sanitize.ts';
import { diagnostics, warn } from '../../diagnostics.ts';
import { getSkillDisplayName } from '../../skills/discovery.ts';
import * as inst from '../../agents/installer.ts';
import { agents, isUniversalAgent, readsCanonicalGlobally } from '../../agents/definitions.ts';
import type { Skill as S, AgentType as A } from '../../types.ts';
import { getUpdateNotice } from '../update/notice.ts';
import * as T from './targets.ts';
import type { TargetInstallResult } from './pipeline.ts';
import * as gi from '../../utils/gitignore.ts';

export interface CategoryConflict {
  path: string;
  skills: string[];
}
export const DONE_OUTRO =
  pc.green('Done!') + pc.dim('  Review skills before use; they run with full agent permissions.');
type Mode = inst.InstallMode;
type Tgt = T.InstallTarget;
type CCMap = Map<string, Map<string, CategoryConflict>>;
type Plan = { overwriteStatus: Map<string, Map<string, boolean>>; categoryConflicts: CCMap };
type CopyRow = { agent: string; path: string; skipReason?: string };
type ResRow = { agent: string; symlinkFailed?: boolean; skipped?: boolean; skipReason?: string };
type SumItem = { name: string; pluginName?: string; extra?: string[] };
type SumO = { interactive: boolean; byPlugin?: boolean; useAgentLines?: boolean };
type ListRow = { label: string; description: string; extra?: string; pluginName?: string };
type RepRow = Omit<TargetInstallResult, 'agentType'>;
type GiRow = { skipped?: boolean; canonicalPath?: string; path: string };
type Notice = Promise<string | null>;
type GiRes = { status: string; added: string[]; removed: string[] };
type AutoRow = { label: string; description?: string };
type Named = { name: string; installName?: string };
const MISSING_DIR = 'missing-agent-project-directory';
const SKIP_SUF = ` ${pc.dim('(project directory not found)')}`;
type FmtRow = [string, string[], string?];
function fmtLines(rows: FmtRow[]) {
  return rows.flatMap(([tag, items, suf = '']) =>
    items.length ? [`  ${tag} ${formatList(items)}${suf}`] : []
  );
}
function splitAgents(list: A[], global: boolean) {
  const universal: string[] = [];
  const symlinked: string[] = [];
  for (const a of list) {
    const dest = (global ? readsCanonicalGlobally(a) : isUniversalAgent(a)) ? universal : symlinked;
    dest.push(agents[a].displayName);
  }
  return { universal, symlinked };
}
export function formatEveInstallPromptMessage(skills: S[]): string {
  const names = skills.map((s) => pc.cyan(getSkillDisplayName(s)));
  const named = formatList(names, 3);
  const sub = stripTerminalEscapes(named).length <= 80 ? named : `${skills.length} selected skills`;
  return `Detected an eve project. Install ${sub} for your ${T.EVE_AGENT_LABEL} to use?`;
}
export function buildAgentSummaryLines(list: A[], mode: Mode, global: boolean): string[] {
  if (mode !== 'symlink')
    return fmtLines([[pc.dim('copy →'), list.map((a) => agents[a].displayName)]]);
  const { universal, symlinked } = splitAgents(list, global);
  const rows: FmtRow[] = [
    [pc.green('universal:'), universal],
    [pc.dim('symlink →'), symlinked],
  ];
  return fmtLines(rows);
}
export async function checkInstallPlan(names: string[], targets: Tgt[], g: boolean): Promise<Plan> {
  const overwriteStatus = new Map<string, Map<string, boolean>>();
  const categoryConflicts: CCMap = new Map();
  const check = async (sk: string) => {
    const ow = new Map<string, boolean>();
    const cc = new Map<string, CategoryConflict>();
    overwriteStatus.set(sk, ow);
    categoryConflicts.set(sk, cc);
    await Promise.all(
      targets.map(async (t) => {
        const o = { global: g, eveSubagent: t.subagent };
        const k = T.targetKey(t);
        ow.set(k, await inst.isSkillInstalled(sk, t.agent, o));
        try {
          const path = inst.getInstallPath(sk, t.agent, o);
          const skills = await inst.findCategoryDirSkills(path);
          if (skills.length) cc.set(k, { path, skills });
        } catch {}
      })
    );
  };
  await Promise.all(names.map(check));
  return { overwriteStatus, categoryConflicts };
}
export function categoryConflictLine(name: string, c: CategoryConflict): string {
  const shown = `${c.skills.slice(0, 3).join(', ')}${c.skills.length > 3 ? ', …' : ''}`;
  return `  ${pc.red('conflicts with category:')} ${name} ${pc.dim(`(${basename(c.path)}/ contains ${shown})`)}`;
}
export function warnCategoryConflicts(bySkill: CCMap): void {
  const all = [...bySkill.values()].flatMap((m) => [...m.values()]);
  if (!all.length) return;
  logInfo();
  for (const c of new Map(all.map((x) => [x.path, x])).values())
    warn(diagnostics.SKILLS_CATEGORY_DIR_CONFLICT(c));
}
export function buildTargetSummaryLines(targets: Tgt[], mode: Mode, global: boolean): string[] {
  const root = targets.filter((t) => !t.subagent).map((t) => t.agent);
  const { universal, symlinked } = splitAgents(root, global);
  const lbl = pc.dim(mode === 'symlink' ? 'symlink →' : 'copy →');
  const subs = targets.filter((t) => t.subagent).map(T.targetDisplayName);
  const r1: FmtRow = [pc.green('universal:'), universal];
  return fmtLines([r1, [lbl, symlinked], [pc.dim('copy →'), subs]]);
}
export function buildSummaryPathLines(sk: string, tgts: Tgt[], m: Mode, g: boolean, cwd: string) {
  const toLine = ({ agent, subagent }: Tgt) => {
    const o = { global: g, cwd, eveSubagent: subagent };
    const d =
      m === 'copy' ? inst.getInstallPath(sk, agent, o) : inst.getCanonicalPath(sk, { ...o, agent });
    return pc.cyan(shortenPath(d, cwd));
  };
  return [...new Set(tgts.map(toLine))];
}
export async function renderInstallSummary(
  items: SumItem[],
  tgts: Tgt[],
  m: Mode,
  g: boolean,
  cwd: string,
  o: SumO
) {
  const names = items.map((x) => x.name);
  const plan = await checkInstallPlan(names, tgts, g);
  const lines: string[] = [];
  const render = (list: SumItem[]) => {
    for (const item of list) {
      if (lines.length) lines.push('');
      lines.push(...buildSummaryPathLines(item.name, tgts, m, g, cwd));
      const cc = plan.categoryConflicts.get(item.name);
      const owMap = plan.overwriteStatus.get(item.name);
      const pl = tgts.filter((t) => !cc?.has(T.targetKey(t)));
      let aL: string[] = [];
      if (!o.useAgentLines) aL = buildTargetSummaryLines(pl, m, g);
      else if (pl.length)
        aL = buildAgentSummaryLines(
          pl.map((t) => t.agent),
          m,
          g
        );
      const ow = pl.filter((t) => owMap?.get(T.targetKey(t))).map(T.targetDisplayName);
      lines.push(...aL, ...(item.extra ?? []), ...fmtLines([[pc.yellow('overwrites:'), ow]]));
      for (const t of tgts) {
        const c = cc?.get(T.targetKey(t));
        if (c) lines.push(categoryConflictLine(T.targetDisplayName(t), c));
      }
    }
  };
  if (o.byPlugin) pushByPlugin(lines, items, render);
  else render(items);
  logInfo();
  confirmationNote(lines.join('\n'), 'Installation Summary', o.interactive);
  return plan;
}
export function buildCopyResultLines(skill: string, results: CopyRow[], cwd: string): string[] {
  const lines = [`${pc.green('✓')} ${skill} ${pc.dim('(copied)')}`];
  const seen = new Set<string>();
  const skipped: string[] = [];
  for (const r of results) {
    if (r.skipReason === MISSING_DIR) skipped.push(r.agent);
    else {
      const sp = shortenPath(r.path, cwd);
      if (!seen.has(sp)) seen.add(sp) && lines.push(`  ${pc.dim('→')} ${sp}`);
    }
  }
  return [...lines, ...fmtLines([[pc.yellow('skipped:'), skipped, SKIP_SUF]])];
}
export function buildResultLines(results: ResRow[], list: A[], global: boolean): string[] {
  const { universal, symlinked } = splitAgents(list, global);
  const pick = (fn: (r: ResRow) => unknown) => results.filter(fn).map((r) => r.agent);
  const ok = pick((r) => !r.symlinkFailed && !r.skipped && !universal.includes(r.agent));
  const copied = pick((r) => r.symlinkFailed && !r.skipped);
  const isSkip = (r: ResRow) =>
    r.skipped && r.skipReason === MISSING_DIR && symlinked.includes(r.agent);
  const r1: FmtRow = [pc.green('universal:'), universal];
  const r2: FmtRow = [pc.dim('symlinked:'), ok];
  const r3: FmtRow = [pc.yellow('copied:'), copied];
  return fmtLines([r1, r2, r3, [pc.yellow('skipped:'), pick(isSkip), SKIP_SUF]]);
}
export function logAutoSelectedSkills(entries: AutoRow[]): void {
  if (entries.length !== 1) return void p.log.info(`Installing all ${entries.length} skills`);
  p.log.info(`Skill: ${pc.cyan(entries[0]!.label)}`);
  if (entries[0]!.description) p.log.message(pc.dim(entries[0]!.description));
}
export function showSkillList(entries: ListRow[], outro: string) {
  console.log();
  p.log.step(pc.bold('Available Skills'));
  const show = (list: ListRow[]) => {
    for (const s of list) {
      p.log.message(`  ${pc.cyan(s.label)}`);
      p.log.message(`    ${pc.dim(s.description)}`);
      if (s.extra) p.log.message(`    ${pc.dim(s.extra)}`);
    }
  };
  const { groups, ungrouped } = groupByPlugin(entries);
  for (const [title, g] of groups) {
    console.log(pc.bold(title));
    show(g);
    console.log();
  }
  if (ungrouped.length) {
    if (groups.length) console.log(pc.bold('General'));
    show(ungrouped);
  }
  console.log();
  p.outro(outro);
}
export function startUpdateNotice(global: boolean, list: Named[]) {
  if (isQuiet()) return Promise.resolve(null);
  const exclude = list.flatMap((s) => [s.name, s.installName ?? s.name]);
  return getUpdateNotice(global, { exclude }).catch(() => null);
}
export async function printUpdateNotice(pending: Notice): Promise<void> {
  const notice = await pending;
  if (notice) p.log.info(notice);
}
export function groupByPlugin<T extends { pluginName?: string }>(items: T[]) {
  const grouped: Record<string, T[]> = {};
  const ungrouped: T[] = [];
  for (const item of items)
    (item.pluginName ? (grouped[item.pluginName] ??= []) : ungrouped).push(item);
  const keys = Object.keys(grouped).sort();
  return { groups: keys.map((n): [string, T[]] => [kebabToTitle(n), grouped[n]!]), ungrouped };
}
type WithPlug = { pluginName?: string };
export function pushByPlugin<T extends WithPlug>(
  lines: string[],
  items: T[],
  fn: (x: T[]) => void
) {
  const { groups, ungrouped } = groupByPlugin(items);
  for (const [title, group] of groups) {
    lines.push('', pc.bold(title));
    fn(group);
  }
  if (ungrouped.length) {
    if (groups.length) lines.push('', pc.bold('General'));
    fn(ungrouped);
  }
}
export function reportInstallResults(results: RepRow[], list: A[], global: boolean, cwd: string) {
  const ok = results.filter((r) => r.success);
  const failed = results.filter((r) => !r.success);
  if (ok.length) {
    const bySkill = Map.groupBy(ok, (r) => r.skill);
    const lines: string[] = [];
    const firsts = [...bySkill.values()].map((l) => l[0]!);
    pushByPlugin(lines, firsts, (entries) => {
      for (const f of entries) {
        const sr = bySkill.get(f.skill)!;
        const lbl = f.canonicalPath ? shortenPath(f.canonicalPath, cwd) : f.skill;
        if (f.mode === 'copy') lines.push(...buildCopyResultLines(f.skill, sr, cwd));
        else lines.push(`${pc.green('✓')} ${lbl}`, ...buildResultLines(sr, list, global));
      }
    });
    const title = pc.green(`Installed ${bySkill.size} skill${bySkill.size !== 1 ? 's' : ''}`);
    p.note(lines.join('\n'), title);
    const symFails = ok.filter((r) => r.mode === 'symlink' && r.symlinkFailed);
    if (symFails.length) {
      p.log.warn(pc.yellow(`Symlinks failed for: ${formatList(symFails.map((r) => r.agent))}`));
      const tip =
        '  Files were copied instead. On Windows, enable Developer Mode for symlink support.';
      diagnosticDetail(pc.dim(tip));
    }
  }
  if (failed.length) {
    logInfo();
    p.log.error(pc.red(`Failed to install ${failed.length}`));
    for (const r of failed)
      diagnosticDetail(`  ${pc.red('✗')} ${r.skill} → ${r.agent}: ${pc.dim(r.error)}`);
    process.exitCode = 1;
  }
}
export async function printDone(updateNotice: Notice): Promise<void> {
  await printUpdateNotice(updateNotice);
  logInfo();
  p.outro(DONE_OUTRO);
}
export async function finishAddInstall(
  r: RepRow[],
  a: A[],
  g: boolean,
  cwd: string,
  cc: CCMap,
  n: Notice
) {
  reportInstallResults(r, a, g, cwd);
  warnCategoryConflicts(cc);
  await printDone(n);
}
export function logGitignoreResult(r: GiRes, dryRun = false) {
  const bad = `Skipped updating ${pc.cyan('.gitignore')}: found ${gi.GITIGNORE_START_MARKER} without matching ${gi.GITIGNORE_END_MARKER}`;
  if (r.status === 'malformed') return void p.log.warn(bad);
  if (r.status !== 'created' && r.status !== 'updated') return;
  const parts: string[] = [];
  if (r.added.length) parts.push(`+${r.added.length}`);
  if (r.removed.length) parts.push(`-${r.removed.length}`);
  const verbs = dryRun ? ['Would create', 'Would update'] : ['Created', 'Updated'];
  const suf = parts.length ? ` ${pc.dim(`(${parts.join(', ')})`)}` : '';
  p.log.info(`${verbs[+(r.status !== 'created')]} ${pc.cyan('.gitignore')}${suf}`);
}
export async function applyAddGitignore(cwd: string, written: readonly string[]): Promise<void> {
  try {
    const paths = await gi.collectInstalledPathsForGitignore(cwd, written);
    if (paths.length) logGitignoreResult(await gi.addPathsToGitignore({ cwd, paths }));
  } catch (e) {
    p.log.warn(`Could not update .gitignore: ${e instanceof Error ? e.message : String(e)}`);
  }
}
export function applyResultsGitignore(cwd: string, ok: readonly GiRow[]) {
  const pick = (r: GiRow) =>
    r.skipped ? (r.canonicalPath ? [r.canonicalPath] : []) : [r.canonicalPath, r.path];
  const paths = ok.flatMap(pick).filter((x): x is string => Boolean(x));
  return applyAddGitignore(cwd, paths);
}

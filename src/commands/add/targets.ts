import type { Diagnostic } from 'nostics';
import { p } from '../../ui/prompts.ts';
import { pc } from '../../ui/color.ts';
import { searchMultiselect } from '../../ui/search-multiselect.ts';
import { diagnostics, formatError } from '../../diagnostics.ts';
import { getAgentBaseDir, type InstallMode as Mode } from '../../agents/installer.ts';
import * as def from '../../agents/definitions.ts';
import { detectAgent, getAgentType } from '../../agents/detect.ts';
import { getLastSelectedAgents, saveSelectedAgents } from '../../lock/global.ts';
import { isAgentAllowed } from '../../api/config.ts';
import type { AgentsConfig } from '../../api/types.ts';
import type { AgentType as A, Spinner } from '../../types.ts';

export const isCancelled = (v: unknown): v is symbol => typeof v === 'symbol';
export const EVE_AGENT_LABEL = 'eve agent';
export interface InstallTarget {
  agent: A;
  subagent?: string;
}
type Sel = { agents: A[]; scope?: boolean; explicit: boolean; automatic?: 'all' | 'detected' };
type CancelFn = () => Promise<void>;
type Choice = { value: A; label: string; hint?: string };
type SkipO = { global: boolean; explicitlySelected?: ReadonlySet<A> };
type FinO = { yes?: boolean; explicitlySelected: ReadonlySet<A>; onCancel?: CancelFn };
type ModeO = { copy?: boolean; symlink?: boolean; yes?: boolean; cfgMode?: string };
type UnivO = { global?: boolean; univ: A[]; vis: A[]; fallback?: A[] };
type SelO = { global?: boolean; agentsConfig?: AgentsConfig };
type ChooseO = { agent?: string[]; yes?: boolean; global?: boolean; agentsConfig?: AgentsConfig };
type ChooseH = { onCancel?: CancelFn; eve?: { interactive: boolean; promptMessage: string } };
const Q = 'Which agents do you want to install to?';
const disp = (a: A) => def.agents[a].displayName;
const toOpt = (a: A) => ({ value: a, label: disp(a) });
const hasG = (a: A) => def.agents[a].globalSkillsDir !== undefined;
const safe = <T>(fn: () => Promise<T>) =>
  Promise.resolve()
    .then(fn)
    .catch(() => undefined);
async function cancelWith(fn?: CancelFn): Promise<never> {
  await fn?.();
  exitInstallationCancelled();
}
async function runSelect(msg: string, items: Choice[], fb: A[], extra?: Record<string, unknown>) {
  const valid = items.map((c) => c.value);
  const last = await safe(getLastSelectedAgents);
  const hist = (last?.filter((a) => valid.includes(a as A)) ?? []) as A[];
  const initialSelected = hist.length ? hist : fb;
  const sel = await searchMultiselect({ message: msg, items, initialSelected, ...extra });
  if (!isCancelled(sel)) await safe(() => saveSelectedAgents(sel as string[]));
  return sel as A[] | symbol;
}
export const targetDisplayName = ({ agent, subagent }: InstallTarget) =>
  subagent ? `${disp(agent)} (${subagent})` : disp(agent);
export const targetKey = ({ agent, subagent }: InstallTarget) =>
  subagent ? `${agent}:${subagent}` : agent;
export function buildInstallTargets(list: A[], subs: Array<string | undefined>): InstallTarget[] {
  const exp = (agent: A): InstallTarget[] =>
    agent === 'eve' ? subs.map((subagent) => ({ agent, subagent })) : [{ agent }];
  return list.flatMap(exp);
}
export function ensureUniversalAgents(list: A[]): A[] {
  const univ = def.getUniversalAgents().filter(def.readsCanonicalGlobally);
  return [...new Set([...list, ...univ])];
}
export function defaultInstallMode(targets: InstallTarget[], global: boolean): Mode {
  const dirs = new Set(targets.map((t) => getAgentBaseDir(t.agent, global, undefined, t.subagent)));
  return dirs.size <= 1 || targets.every((t) => t.agent === 'eve') ? 'copy' : 'symlink';
}
export async function nonInteractiveTargetAgents(cwd = process.cwd(), { preferEve = true } = {}) {
  const d = await detectAgent();
  const host = d.isAgent ? getAgentType(d.agent.name) : null;
  if (host) return ensureUniversalAgents([host]);
  const inst = await def.detectInstalledAgents(cwd);
  if (preferEve && inst.includes('eve')) return ['eve'] as A[];
  return inst.length ? ensureUniversalAgents(inst) : (Object.keys(def.agents) as A[]);
}
export function exitInstallationCancelled(): never {
  p.cancel('Installation cancelled');
  if (!process.stdin.isTTY) {
    console.error(formatError(diagnostics.SKILLS_PROMPT_REQUIRES_TTY()));
    process.exit(1);
  }
  process.exit(0);
}
export function promptForAgents(message: string, items: Choice[]): Promise<A[] | symbol> {
  const valid = items.map((c) => c.value);
  const fb = (['claude-code', 'opencode', 'codex', 'grok'] as A[]).filter((a) => valid.includes(a));
  return runSelect(message, items, fb, { required: true });
}
export function skipAgentsWithoutGlobalDir(list: A[], o: SkipO): A[] {
  if (!o.global) return list;
  const keep = (a: A) => hasG(a) || o.explicitlySelected?.has(a);
  const skip = list.filter((a) => !keep(a));
  if (!skip.length || !list.some(hasG)) return list;
  p.log.info(`Skipping ${skip.map(disp).join(', ')}: no global skills directory`);
  return list.filter(keep);
}
export function validateRequestedAgents(req: string[], cfg?: AgentsConfig): Diagnostic | null {
  const valid = Object.keys(def.agents);
  const invalid = req.filter((a) => !valid.includes(a));
  if (invalid.length) return diagnostics.SKILLS_INVALID_AGENTS({ invalid, valid });
  const bad = cfg ? req.filter((a) => !isAgentAllowed(a, cfg)) : [];
  return bad.length ? diagnostics.SKILLS_AGENT_NOT_ALLOWED({ agents: bad }) : null;
}
export async function finalizeTargetAgents(chosen: Sel, o: FinO) {
  let { scope } = chosen;
  if (scope === undefined && !o.yes && chosen.agents.some(hasG)) {
    scope = await promptForInstallScope(o.onCancel);
  }
  const installGlobally = scope ?? false;
  const skipO = { global: installGlobally, explicitlySelected: o.explicitlySelected };
  const targetAgents = chosen.explicit
    ? chosen.agents
    : skipAgentsWithoutGlobalDir(chosen.agents, skipO);
  if (chosen.automatic === 'all') p.log.info(`Installing to all ${targetAgents.length} agents`);
  else if (chosen.automatic === 'detected') {
    p.log.info(`Installing to: ${targetAgents.map((a) => pc.cyan(disp(a))).join(', ')}`);
  }
  return { targetAgents, installGlobally };
}
type PickOpts<T> = Parameters<typeof p.select<T>>[0]['options'];
async function pickOpt<T>(message: string, rows: Array<[T, string, string]>, fn?: CancelFn) {
  const options = rows.map(([value, label, hint]) => ({ value, label, hint })) as PickOpts<T>;
  const val = await p.select<T>({ message, options });
  return p.isCancel(val) ? cancelWith(fn) : val;
}
const SCOPE_R: Array<[boolean, string, string]> = [
  [false, 'Project', 'Install in current directory (committed with your project)'],
  [true, 'Global', 'Install in home directory (available across all projects)'],
];
const MODE_R: Array<[Mode, string, string]> = [
  ['symlink', 'Symlink (Recommended)', 'Single source of truth, easy updates'],
  ['copy', 'Copy to all agents', 'Independent copies for each agent'],
];
export const promptForInstallScope = (fn?: CancelFn) => pickOpt('Installation scope', SCOPE_R, fn);
export const promptForInstallMode = (fn?: CancelFn) => pickOpt('Installation method', MODE_R, fn);
export async function resolveInstallMode(t: InstallTarget[], g: boolean, o: ModeO, fn?: CancelFn) {
  const cfgM = o.cfgMode === 'copy' || o.cfgMode === 'symlink' ? o.cfgMode : undefined;
  const cfg = o.copy ? 'copy' : o.symlink ? 'symlink' : cfgM;
  const defM = defaultInstallMode(t, g);
  let mode: Mode = cfg ?? defM;
  if (cfg === undefined && !o.yes && mode === 'symlink') mode = await promptForInstallMode(fn);
  const copyLock = mode === 'copy' && (cfg === 'copy' || defM === 'symlink');
  return { mode, lockedMode: copyLock ? { installMode: 'copy' as const } : {} };
}
export async function confirmProceed(yes?: boolean, fn?: CancelFn, initialValue?: boolean) {
  if (yes) return;
  const init = initialValue !== undefined ? { initialValue } : {};
  const ok = await p.confirm({ message: 'Proceed with installation?', ...init });
  if (p.isCancel(ok) || !ok) await cancelWith(fn);
}
export function promptWithUniversalLocked(choices: A[], o: UnivO) {
  const hint = (a: A) => (o.global ? def.agents[a].globalSkillsDir! : def.agents[a].skillsDir);
  const items = choices.map((a) => ({ ...toOpt(a), hint: hint(a) }));
  const hiddenCount = o.univ.length - o.vis.length;
  const lockedSection = {
    title: 'Universal (.agents/skills)',
    items: o.vis.map(toOpt),
    hiddenCount,
  };
  return runSelect(Q, items, o.fallback ?? [], { lockedSection });
}
export function selectAgentsInteractive(o: SelO): Promise<A[] | symbol> {
  const ok = (a: A) =>
    (!o.agentsConfig || isAgentAllowed(a, o.agentsConfig)) && (!o.global || hasG(a));
  const cov = (a: A) => (o.global ? def.readsCanonicalGlobally(a) : def.isUniversalAgent(a));
  const locked = (a: A) => ok(a) && cov(a);
  const other = (Object.keys(def.agents) as A[]).filter((a) => a !== 'eve' && ok(a) && !cov(a));
  const univ = def.getUniversalAgents().filter(locked);
  const vis = def.getVisibleUniversalAgents().filter(locked);
  return promptWithUniversalLocked(other, { global: o.global, univ, vis });
}
export async function detectAgentsWithSpinner(sp: Spinner): Promise<A[]> {
  sp.start('Loading agents…');
  const inst = await def.detectInstalledAgents();
  const total = Object.keys(def.agents).length;
  const msg = `Detected ${inst.length} of ${total} supported agents: ${inst.map(disp).join(', ')}`;
  if (inst.length > 1) sp.stop(msg);
  else sp.clear();
  return inst;
}
export async function chooseTargetAgents(
  o: ChooseO,
  sp: Spinner,
  hooks: ChooseH = {}
): Promise<Sel> {
  const { onCancel, eve } = hooks;
  const cfg = o.agentsConfig;
  const allow = (list: A[]) => (cfg ? list.filter((a) => isAgentAllowed(a, cfg)) : list);
  let scope = o.global;
  const all = allow(Object.keys(def.agents) as A[]);
  const mk = (agents: A[], explicit: boolean, automatic?: 'all' | 'detected'): Sel => ({
    agents,
    scope,
    explicit,
    ...(automatic && { automatic }),
  });
  const pick = async () => {
    scope ??= await promptForInstallScope(onCancel);
    const sel = await selectAgentsInteractive({ global: scope, agentsConfig: cfg });
    return isCancelled(sel) ? cancelWith(onCancel) : mk(sel, true);
  };
  if (o.agent?.includes('*')) return mk(all, false, 'all');
  if (o.agent?.length) return mk(o.agent as A[], false);
  const inst = allow(await detectAgentsWithSpinner(sp));
  if (eve && !o.global && inst.includes('eve') && (o.yes || eve.interactive)) {
    const ok = o.yes ? true : await p.confirm({ message: eve.promptMessage, initialValue: true });
    if (p.isCancel(ok)) await cancelWith(onCancel);
    if (!ok) return pick();
    p.log.info(`Installing to: ${pc.cyan(EVE_AGENT_LABEL)}`);
    return mk(['eve'], !o.yes);
  }
  if (!inst.length) {
    if (o.yes) return mk(all, false, 'all');
    p.log.info('Select agents to install skills to');
    const choices = all.filter((a) => (!eve || a !== 'eve') && (!scope || hasG(a))).map(toOpt);
    const sel = await promptForAgents(Q, choices);
    return isCancelled(sel) ? cancelWith(onCancel) : mk(sel, true);
  }
  if (inst.length === 1 || o.yes) return mk(allow(ensureUniversalAgents(inst)), false, 'detected');
  return pick();
}

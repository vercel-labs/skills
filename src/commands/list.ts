import { formatList, kebabToTitle, shortenPath } from '../ui/format.ts';
import type { AgentType } from '../types.ts';
import { agents } from '../agents/definitions.ts';
import { diagnostics as D, formatError as fe } from '../diagnostics.ts';
import { verifyCliArgs } from './args.ts';
import { listInstalledSkills, type InstalledSkill } from '../agents/installer.ts';
import { getSkillListState, type ListLockEntry } from '../skills/list-state.ts';
import { sanitizeMetadata as san } from '../skills/sanitize.ts';
import { readSkillLock } from '../lock/global.ts';
import { readLocalLock } from '../lock/local.ts';
import type { SkillsConfig } from '../api/types.ts';
import { BOLD, CYAN, DIM, RESET, YELLOW } from '../ui/color.ts';

type ListOptions = { global?: boolean; agent?: string[]; json?: boolean; noConfig?: boolean };
const renamed = (e?: ListLockEntry) =>
  e?.skillName ? ` ${DIM}(renamed from ${san(e.skillName)})${RESET}` : '';
export function parseListOptions(args: string[]): ListOptions {
  const B = { type: 'boolean' } as const;
  const spec = {
    global: { ...B, short: 'g' },
    project: { ...B, short: 'p' },
    json: B,
    'no-config': B,
    agent: { type: 'list', short: 'a', value: 'an agent name' },
  } as const;
  const { values: v } = verifyCliArgs(args, spec);
  const global = v.global ? true : v.project ? false : undefined;
  return { global, json: v.json, agent: v.agent, noConfig: v['no-config'] };
}
export async function runList(args: string[], config?: SkillsConfig): Promise<void> {
  const [log, opts] = [console.log, parseListOptions(args)];
  const scope = opts.global ?? config?.scope === 'global';
  let agentFilter: AgentType[] | undefined;
  if (opts.agent?.length) {
    const valid = Object.keys(agents);
    const invalid = opts.agent.filter((a) => !valid.includes(a));
    if (invalid.length)
      return (log(fe(D.SKILLS_INVALID_AGENTS({ invalid, valid }))), process.exit(1));
    agentFilter = opts.agent as AgentType[];
  }
  const installed = await listInstalledSkills({ global: scope, agentFilter });
  const cwd = process.cwd();
  let locked: Record<string, ListLockEntry> = {};
  try {
    locked = (await (scope ? readSkillLock() : readLocalLock(cwd))).skills;
  } catch (e) {
    if (!D.SKILLS_INVALID_LOCAL_LOCK.is(e) && !D.SKILLS_INVALID_GLOBAL_LOCK.is(e)) throw e;
    console.error(`${YELLOW}Warning: ${fe(e)}${RESET}`);
  }
  const st = await getSkillListState(installed, locked, cwd, !!agentFilter);
  const { getLockEntry, missing, statusOf } = st;
  if (opts.json) {
    const dn = (a: AgentType) => agents[a].displayName;
    const row = (b: object, e: ListLockEntry | undefined, status: string) => ({
      ...b,
      source: e?.source ?? null,
      sourceUrl: e?.sourceUrl ?? null,
      sourceType: e?.sourceType ?? null,
      renamedFrom: e?.skillName ?? null,
      status,
    });
    const toRow = (s: InstalledSkill) => {
      const b = { name: s.name, path: s.canonicalPath, scope: s.scope, agents: s.agents.map(dn) };
      return row(b, getLockEntry(s.name), statusOf(s));
    };
    const sc = scope ? 'global' : 'project';
    const mRow = ([name, e]: [string, ListLockEntry]) =>
      row({ name, path: null, scope: sc, agents: [] }, e, 'missing');
    return log(JSON.stringify([...installed.map(toRow), ...missing.map(mRow)], null, 2));
  }
  const label = scope ? 'Global' : 'Project';
  if (!installed.length && !missing.length) {
    const hint = scope ? 'project skills without -g' : 'global skills with -g';
    return log(
      `${DIM}No ${label.toLowerCase()} skills found.${RESET}\n${DIM}Try listing ${hint}${RESET}`
    );
  }
  const printSkills = (skills: InstalledSkill[], indent: boolean) => {
    const pre = indent ? '  ' : '';
    const maxN = Math.max(0, ...skills.map((s) => san(s.name).length));
    const maxP = Math.max(0, ...skills.map((s) => shortenPath(s.canonicalPath, cwd).length));
    for (const s of skills) {
      const e = getLockEntry(s.name);
      const ag = s.agents.length
        ? formatList(s.agents.map((a) => agents[a].displayName))
        : `${YELLOW}not linked${RESET}`;
      const src = e?.source ? san(e.source) + renamed(e) : `${YELLOW}untracked${RESET}`;
      const mod =
        statusOf(s) === 'modified'
          ? `  ${YELLOW}modified${RESET} ${DIM}(differs from the lock)${RESET}`
          : '';
      const shortP = shortenPath(s.canonicalPath, cwd).padEnd(maxP);
      log(
        `${pre}${CYAN}${san(s.name).padEnd(maxN)}${RESET} ${DIM}${shortP}${RESET}\n${pre}  ${DIM}Agents:${RESET} ${ag}  ${DIM}Source:${RESET} ${src}${mod}`
      );
    }
    log();
  };
  log(`${BOLD}${label} Skills${RESET}\n`);
  const grouped: Record<string, InstalledSkill[]> = Object.create(null);
  const ungrouped: InstalledSkill[] = [];
  for (const s of installed) {
    const g = getLockEntry(s.name)?.pluginName;
    if (g) (grouped[g] ??= []).push(s);
    else ungrouped.push(s);
  }
  const sorted = Object.keys(grouped).sort();
  for (const g of sorted)
    (log(`${BOLD}${kebabToTitle(g)}${RESET}`), printSkills(grouped[g]!, true));
  if (!sorted.length) printSkills(installed, false);
  else if (ungrouped.length) (log(`${BOLD}General${RESET}`), printSkills(ungrouped, true));
  if (missing.length) {
    log(`${BOLD}Missing${RESET} ${DIM}(in the lock file, not on disk)${RESET}`);
    for (const [n, e] of missing)
      log(`  ${CYAN}${san(n)}${RESET}  ${DIM}Source:${RESET} ${san(e.source)}${renamed(e)}`);
    log();
  }
}

import { existsSync } from 'fs';
import * as p from '@clack/prompts';
import { pc } from '../ui/color.ts';
import { getLockedSkillState, readLocalLock } from '../lock/local.ts';
import { fetchSources, installFromSource, renameSkill } from './add/pipeline.ts';
import { verifyCliArgs, type OptionSpec } from './args.ts';
import { runSync } from './sync.ts';
import * as defs from '../agents/definitions.ts';
import { diagnostics as D, formatError } from '../diagnostics.ts';
import { buildLocalUpdateSource } from './update/source.ts';
import { pinProjectSkillCommits } from './update/update.ts';
import { parseSource } from '../sources/parser.ts';
import { isCI } from '../utils/ci.ts';
import * as inst from '../agents/installer.ts';
import { getLastSelectedAgents } from '../lock/global.ts';
import { isAgentAllowed } from '../api/config.ts';
import type { AgentsConfig, SkillsConfig } from '../api/types.ts';
import type { AgentType, Skill } from '../types.ts';

const { cyan: c, dim: d } = pc;
const fmt = (xs: string[]) => xs.map(c).join(', ');
const s = (n: number) => (n === 1 ? '' : 's');
const cnt = (n: number) => `${c(String(n))} skill${s(n)}`;
type InstFlag = 'dryRun' | 'frozenLockfile' | 'force' | 'noConfig' | 'noTelemetry';
export type InstallFromLockOptions = Partial<Record<InstFlag, boolean>> & { agent?: string[] };
type Opts = InstallFromLockOptions;
type AC = AgentsConfig;
type Group = Record<'copy' | 'download' | 'pinned', boolean> & {
  source: string;
  ref?: string;
  skills: string[];
  names: Map<string, string[]>;
};
export async function resolveRestoreAgents(r: string[] | undefined, cwd: string, cfg?: AC) {
  const valid = Object.keys(defs.agents) as AgentType[];
  const allow = (xs: AgentType[]) => (cfg ? xs.filter((a) => isAgentAllowed(a, cfg)) : xs);
  if (r?.includes('*')) return allow(valid);
  let chosen: AgentType[];
  if (r?.length) {
    const invalid = r.filter((a) => !valid.includes(a as AgentType));
    if (invalid.length) throw D.SKILLS_INVALID_AGENTS({ invalid, valid });
    const bad = cfg ? r.filter((a) => !isAgentAllowed(a, cfg)) : [];
    if (bad.length) throw D.SKILLS_AGENT_NOT_ALLOWED({ agents: bad });
    chosen = r as AgentType[];
  } else if (cfg?.default?.length) chosen = allow(cfg.default as AgentType[]);
  else {
    const raw = await getLastSelectedAgents().catch(() => undefined);
    const last = raw?.filter((a) => valid.includes(a as AgentType)) as AgentType[] | undefined;
    chosen = allow(last?.length ? last : await defs.detectInstalledAgents(cwd));
  }
  return [...new Set([...chosen, ...allow(defs.getUniversalAgents())])];
}
export function parseInstallOptions(args: string[]): { options: Opts } {
  const spec: Record<string, OptionSpec> = {
    agent: { type: 'list', short: 'a', value: 'an agent name' },
  };
  const bools =
    'dry-run:dryRun frozen-lockfile no-frozen-lockfile force:force no-config:noConfig no-telemetry:noTelemetry'.split(
      ' '
    );
  for (const f of bools) spec[f.split(':')[0]!] = { type: 'boolean' };
  const v = verifyCliArgs(args, spec).values as Record<string, any>;
  const o: Opts = {};
  if (v.agent) o.agent = v.agent;
  if (v['no-frozen-lockfile'] || v['frozen-lockfile']) o.frozenLockfile = !v['no-frozen-lockfile'];
  for (const f of bools) {
    const [k, out] = f.split(':');
    if (out && v[k!]) (o as any)[out] = true;
  }
  return { options: o };
}
export async function runInstallFromLock(args: string[], cfg?: SkillsConfig, parsed?: Opts) {
  const cwd = process.cwd();
  const opts = parsed ?? parseInstallOptions(args).options;
  const [frozen, dry, log] = [opts.frozenLockfile ?? isCI(), !!opts.dryRun, p.log];
  const fail = (m: string) => (log.error(m), (process.exitCode = 1));
  const lock = await readLocalLock(cwd, { persistMigration: !frozen && !dry });
  const entries = Object.entries(lock.skills);
  if (!entries.length) {
    const fMsg =
      'Cannot install with --frozen-lockfile because skills-lock.json is absent or has no skills';
    if (frozen) return void fail(fMsg);
    const hint = `Add project-level skills with ${c('npx skills add <package>')} (without ${c('-g')})`;
    return (log.warn('No project skills found in skills-lock.json'), log.info(hint));
  }
  const onErr = (e: unknown) => (fail(formatError(e)), null);
  const targets = await resolveRestoreAgents(opts.agent, cwd, cfg?.agents).catch(onErr);
  if (!targets) return;
  const linked = targets.filter((a) => !defs.isUniversalAgent(a));
  const [nm, have, mod, failed]: [string[], string[], string[], string[]] = [[], [], [], []];
  const bySource = new Map<string, Group>();
  for (const [name, entry] of entries) {
    const { sourceType, commit, ref, sourceUrl, installMode, skillName } = entry;
    if (sourceType === 'node_modules') {
      nm.push(name);
      continue;
    }
    const st = opts.force ? null : await getLockedSkillState(name, entry, cwd);
    if (st === 'tracked') {
      have.push(name);
      continue;
    }
    if (st === 'modified') mod.push(name);
    const [download, copy] = [sourceType === 'download', installMode === 'copy'];
    const pinned = !download && !!commit;
    const source = download
      ? (sourceUrl ?? null)
      : buildLocalUpdateSource({ ...entry, ref: commit ?? ref });
    if (!source) {
      (log.error(formatError(D.SKILLS_LOCK_MISSING_SOURCE_URL({ skill: c(name) }))),
        failed.push(name));
      continue;
    }
    const key = `${copy}:${download}:${source}\n${pinned ? (ref ?? '') : ''}`;
    let g = bySource.get(key);
    if (!g) {
      g = { source, ref, pinned, copy, download, skills: [], names: new Map() };
      bySource.set(key, g);
    }
    g.skills.push(name);
    const sn = (skillName ?? name).toLowerCase();
    g.names.set(sn, [...(g.names.get(sn) ?? []), name]);
  }
  have.length &&
    log.info(`${cnt(have.length)} already installed ${d('(use --force to reinstall)')}`);
  const wr = dry ? 'would restore' : 'restoring';
  const modMsg = `${fmt(mod)} ${mod.length === 1 ? 'does' : 'do'} not match skills-lock.json; ${wr} the locked version`;
  if (mod.length) log.warn(modMsg);
  const remote = entries.length - nm.length - have.length;
  const rMsg = `${dry ? 'Would restore' : 'Restoring'} ${cnt(remote)} from skills-lock.json into ${d('.agents/skills/')}`;
  if (remote > 0) log.info(rMsg);
  const agNames = linked.map((a) => defs.agents[a].displayName).join(', ');
  if (linked.length && (remote > 0 || have.length))
    log.info(`${dry ? 'Would link' : 'Linking'} to ${agNames}`);
  if (dry) {
    for (const { source, copy, skills } of bySource.values())
      log.message(`${fmt(skills)} ${d(`from ${source}${copy ? ' (copy)' : ''}`)}`);
    bySource.clear();
  } else {
    for (const name of have) {
      const path = inst.getCanonicalPath(name, { cwd });
      const mode = (lock.skills[name]?.installMode === 'copy' ? 'copy' : 'symlink') as
        'copy' | 'symlink';
      const io = { cwd, mode, createMissingAgentRoot: true };
      for (const ag of linked) {
        if (existsSync(inst.getInstallPath(name, ag, { cwd }))) continue;
        const r = await inst.installSkillForAgent({ name, description: '', path }, ag, io);
        const dn = defs.agents[ag].displayName;
        if (!r.success) fail(`Failed to link ${c(name)} to ${dn}: ${r.error}`);
      }
    }
  }
  const groups = [...bySource.values()];
  const srcNames = (g: Group) => g.skills.map((n) => lock.skills[n]?.skillName ?? n);
  const toReq = (g: Group) => {
    const parsed = g.download
      ? { type: 'download' as const, url: g.source }
      : parseSource(g.source);
    return { parsed, skills: srcNames(g), ...(g.download && { fullDepth: true }) };
  };
  const fetched = await fetchSources(groups.map(toReq));
  let restored = 0;
  for (const [i, g] of groups.entries()) {
    const src = fetched[i]!;
    const target = g.pinned ? { ...src, parsed: { ...src.parsed, ref: g.ref } } : src;
    const mapOne = (sk: Skill) =>
      (g.names.get(sk.name.toLowerCase()) ?? [sk.name]).map((n) =>
        n.toLowerCase() === sk.name.toLowerCase() ? sk : renameSkill(sk, n)
      );
    const select = async (found: Skill[]) => found.flatMap(mapOne);
    const hasRen = g.skills.some((n) => lock.skills[n]?.skillName);
    const io = {
      skills: srcNames(g),
      ...(hasRen && { select }),
      agents: targets,
      ...(g.copy && { installMode: 'copy' as const }),
      ...(frozen && { frozenLock: lock }),
    };
    const res = await installFromSource(target, io);
    if (res.error)
      (log.error(`Failed to restore ${fmt(g.skills)} from ${c(g.source)}: ${res.error}`),
        failed.push(...g.skills));
    else {
      ((restored += res.installed.length), log.success(`Restored ${fmt(res.installed)}`));
      const done = new Set(res.installed.map((n) => n.toLowerCase()));
      const miss = g.skills.filter((n) => !done.has(n.toLowerCase()));
      if (miss.length)
        (log.error(`${fmt(miss)} not found in ${c(g.source)}`), failed.push(...miss));
      for (const f of res.failed) fail(f);
    }
  }
  const onPin = (n: number) =>
    n > 0 && log.info(`Recorded the installed commit for ${cnt(n)} in skills-lock.json`);
  const onPinErr = (e: unknown) =>
    log.warn(`Could not record installed commits: ${formatError(e)}`);
  if (!frozen && !dry) await pinProjectSkillCommits(have, cwd).then(onPin, onPinErr);
  if (nm.length) {
    log.info(`${cnt(nm.length)} from node_modules`);
    const onSyncErr = (e: unknown) => (
      log.error(
        `Failed to sync node_modules skills: ${e instanceof Error ? formatError(e) : 'Unknown error'}`
      ),
      failed.push(...nm)
    );
    await runSync(args, {
      dryRun: dry,
      frozenLockfile: frozen,
      yes: true,
      agent: targets,
      ...(cfg && { config: cfg }),
    }).catch(onSyncErr);
  }
  if (failed.length) {
    const pre = restored > 0 ? `Restored ${restored} skill${s(restored)}; failed` : 'Failed';
    fail(
      `${pre} to restore ${failed.length} skill${s(failed.length)} from skills-lock.json: ${fmt(failed)}`
    );
  }
}

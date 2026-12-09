import * as pr from '../ui/prompts.ts';
import { pc } from '../ui/color.ts';
import { realpathSync } from 'fs';
import { readdir, rm, lstat, realpath } from 'fs/promises';
import { join, relative, sep } from 'path';
import { agents, detectInstalledAgents, getEveSubagents } from '../agents/definitions.ts';
import { diagnostics as D, formatError as fe, warn } from '../diagnostics.ts';
import { verifyCliArgs, type OptionSpec } from './args.ts';
import { track } from '../utils/telemetry.ts';
import { getOwnerRepo, isRepoPrivate, parseOwnerRepo } from '../sources/parser.ts';
import { isGitHubComSource, sanitizeTelemetryUrl } from './add/pipeline.ts';
import { detectAgent } from '../agents/detect.ts';
import * as gl from '../lock/global.ts';
import * as ll from '../lock/local.ts';
import { hasSkillMd } from '../skills/discovery.ts';
import { sanitizeMetadata } from '../skills/sanitize.ts';
import { isAgentAllowed } from '../api/config.ts';
import type { SkillsConfig } from '../api/types.ts';
import type { AgentType } from '../types.ts';
import * as inst from '../agents/installer.ts';

type RmFlag =
  'global' | 'yes' | 'all' | 'failOnAgentError' | 'quiet' | 'lockfile' | 'noTelemetry' | 'noConfig';
export type RemoveOptions = Partial<Record<RmFlag, boolean>> & {
  agent?: string[];
  config?: SkillsConfig;
};
export type RemoveSkillResult = {
  skill: string;
  success: boolean;
  keptByAgents?: string[];
} & Partial<Record<'source' | 'sourceType' | 'skillName' | 'error', string>>;
type Warn = (m: string) => void;
type RmOpts = { global: boolean; cwd: string; targetAgents: AgentType[]; onWarn?: Warn } & Partial<
  Record<'lockfile' | 'failOnAgentError', boolean>
>;
type StrMap = Record<string, string | undefined>;
type LocalEntry = ll.LocalSkillLockEntry;
const san = inst.sanitizeName;
const failExit = (e: unknown): never => (pr.p.log.error(fe(e)), process.exit(1));
export function resolveSkillsToRemove(r: string[], d: string[], k: string[] = [], s: StrMap = {}) {
  const bySan = new Map<string, string>();
  for (const f of d) bySan.set(san(f), f);
  for (const x of k) bySan.set(san(x), x);
  const out = new Set<string>();
  for (const name of r) {
    const hit = bySan.get(san(name));
    if (hit) out.add(hit);
    else for (const x of k) if (s[x] === name) out.add(x);
  }
  return [...out];
}
export const findUntrackedSkills = (dirs: string[], keys: string[]) => {
  const tracked = new Set(keys.map(san));
  return dirs.filter((f) => !tracked.has(san(f)));
};
export async function removeCommand(names: string[], opts: RemoveOptions): Promise<void> {
  if (opts.quiet && !pr.isQuiet()) return pr.withQuietOutput(() => removeCommand(names, opts));
  const { log } = pr.p;
  const cancel = (): never => (pr.p.cancel('Removal cancelled'), process.exit(0));
  const ar = await detectAgent();
  if (ar.isAgent) ((opts.yes = true), pr.agentDetectedNote(ar.agent.name, 'removing'));
  if (names.includes('*')) ((opts.all = true), (names = names.filter((n) => n !== '*')));
  const [cfg, allAgents] = [opts.config, Object.keys(agents) as AgentType[]];
  const aCfg = cfg?.agents;
  const allowed = aCfg ? allAgents.filter((a) => isAgentAllowed(a, aCfg)) : allAgents;
  if (opts.agent?.includes('*')) opts.agent = allowed;
  const named = names.filter((n) => n !== '*');
  if (opts.all && named.length) failExit(D.SKILLS_REMOVE_ALL_WITH_NAMES({ example: named[0]! }));
  const [global, cwd, sp] = [opts.global ?? cfg?.scope === 'global', process.cwd(), pr.p.spinner()];
  sp.start('Scanning for installed skills…');
  const found = await scanInstalledSkillNames(global, cwd, (m) => log.warn(m));
  sp.stop(`Found ${found.length} unique installed skill(s)`);
  const locks = global ? (await gl.readSkillLock()).skills : (await ll.readLocalLock(cwd)).skills;
  const keys = Object.keys(locks);
  const srcByKey = Object.fromEntries(keys.map((k) => [k, locks[k]?.source]));
  const req = opts.all ? keys : names;
  const resolved = req.length ? resolveSkillsToRemove(req, found, keys, srcByKey) : [];
  const skipEmpty = opts.quiet && named.length;
  if (!found.length && !resolved.length && !skipEmpty)
    return pr.p.outro(pc.yellow('No skills found to remove.'));
  if (opts.agent?.length) {
    const invalid = opts.agent.filter((a) => !allAgents.includes(a as AgentType));
    if (invalid.length) failExit(D.SKILLS_INVALID_AGENTS({ invalid, valid: allAgents }));
    const bad = aCfg ? opts.agent.filter((a) => !isAgentAllowed(a, aCfg)) : [];
    if (bad.length) failExit(D.SKILLS_AGENT_NOT_ALLOWED({ agents: bad }));
  }
  let selected = resolved;
  if (opts.all) {
    const untracked = findUntrackedSkills(found, keys);
    if (untracked.length) log.warn(fe(D.SKILLS_REMOVE_UNTRACKED_SKIPPED({ skills: untracked })));
  } else if (names.length) {
    if (!selected.length)
      return log.error(fe(D.SKILLS_NO_MATCHING_SKILLS({ requested: names, available: [] })));
  } else {
    const message = `Select skills to remove ${pc.dim('(space to toggle)')}`;
    const options = found.map((v) => ({ value: v, label: v }));
    const picked = await pr.p.multiselect({ message, options, required: true });
    if (pr.p.isCancel(picked)) cancel();
    selected = resolveSkillsToRemove(picked as string[], found, keys);
  }
  if (!global) {
    const gt = await findGloballyTrackedSkills(selected, cwd);
    if (gt.length) failExit(D.SKILLS_REMOVE_GLOBALLY_TRACKED({ skills: gt }));
  }
  if (!selected.length) {
    const sc = global ? 'globally managed' : 'lock-tracked';
    const msg = opts.all ? `No ${sc} skills found to remove.` : 'No skills found to remove.';
    return pr.p.outro(pc.yellow(msg));
  }
  const targetAgents = opts.agent?.length ? (opts.agent as AgentType[]) : allowed;
  if (!opts.agent?.length) sp.stop(`Targeting ${targetAgents.length} potential agent(s)`);
  if (!targetAgents.length) failExit(D.SKILLS_NO_TARGET_AGENTS());
  if (!opts.yes) {
    const bullets = selected.map((s) => `  ${pc.red('•')} ${s}`);
    (pr.logInfo(), pr.confirmationLines('Skills to remove:', bullets), pr.logInfo());
    const message = `Are you sure you want to uninstall ${selected.length} skill(s)?`;
    const ok = await pr.p.confirm({ message });
    if (pr.p.isCancel(ok) || !ok) cancel();
  }
  sp.start('Removing skills…');
  const lockfile = opts.lockfile ?? cfg?.lockfile ?? true;
  const [onWarn, failOnAgentError] = [(m: string) => log.warn(m), opts.failOnAgentError];
  const rmOpts = { global, cwd, targetAgents, lockfile, failOnAgentError, onWarn };
  const results = await removeInstalledSkills(selected, rmOpts);
  sp.stop('Removal process complete');
  const [ok, bad] = [results.filter((r) => r.success), results.filter((r) => !r.success)];
  await trackRemovals(results, targetAgents, global);
  if (ok.length) {
    const kept = ok.filter((r) => r.keptByAgents?.length);
    const full = ok.length - kept.length;
    if (full > 0) log.success(pc.green(`Successfully removed ${full} skill(s)`));
    const agNames = targetAgents.map((a) => agents[a].displayName).join(', ');
    for (const r of kept)
      log.info(
        `Removed ${sanitizeMetadata(r.skill)} from ${agNames}; kept canonical copy (still used by ${r.keptByAgents!.join(', ')})`
      );
  }
  if (bad.length) {
    if (failOnAgentError) process.exitCode = 1;
    log.error(pc.red(`Failed to remove ${bad.length} skill(s)`));
    for (const r of bad) pr.diagnosticDetail(`  ${pc.red('✗')} ${r.skill}: ${r.error}`);
  }
  (pr.logInfo(), pr.p.outro(pc.green('Done!')));
}
export async function scanInstalledSkillNames(isGlobal: boolean, cwd: string, onWarn?: Warn) {
  const names = new Set<string>();
  const all = Object.values(agents);
  const gDirs = all.flatMap((a) => (a.globalSkillsDir ? [a.globalSkillsDir] : []));
  const pDirs = [
    ...all.map((a) => join(cwd, a.skillsDir)),
    ...getEveSubagents(cwd).map((s) => inst.getEveSubagentSkillsDir(s, cwd)),
  ];
  for (const dir of [inst.getCanonicalSkillsDir(isGlobal, cwd), ...(isGlobal ? gDirs : pDirs)]) {
    try {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        if (e.name.startsWith('.')) continue;
        const pth = join(dir, e.name);
        if ((await inst.isDirEntryOrSymlinkToDir(e, pth)) && (await hasSkillMd(pth)))
          names.add(e.name);
      }
    } catch (e) {
      if (e instanceof Error && (e as NodeJS.ErrnoException).code !== 'ENOENT')
        onWarn?.(`Could not scan directory ${dir}: ${e.message}`);
    }
  }
  return [...names].sort();
}
export async function findGloballyTrackedSkills(selected: string[], cwd: string) {
  let same = false;
  try {
    same =
      realpathSync(inst.getCanonicalSkillsDir(false, cwd)) ===
      realpathSync(inst.getCanonicalSkillsDir(true));
  } catch {}
  if (!same) return [];
  const local = (await ll.readLocalLock(cwd)).skills;
  const gNames = new Set(Object.keys((await gl.readSkillLock()).skills).map(san));
  return selected.filter((s) => !local[s] && gNames.has(san(s)));
}
async function cleanAgentPath(p: string, canon: string, cwd: string, e?: LocalEntry, chk = false) {
  const stats = await lstat(p).catch(() => null);
  if (!stats) return;
  if (!stats.isSymbolicLink()) {
    const rp = await realpath(p).catch(() => null);
    if (rp && rp === (await realpath(canon).catch(() => null))) return;
    if (chk && !(relative(cwd, p).split(sep)[0] ?? '').startsWith('.')) {
      const h = !e ? null : await ll.computeSkillFolderHash(p).catch(() => undefined);
      if (
        !e ||
        (e.sourceType === 'local' && inst.pathsOverlap(e.source, p)) ||
        h !== e.computedHash
      )
        return warn(D.SKILLS_REMOVE_UNMANAGED_DIR_KEPT({ path: p }));
    }
  } else if ((await inst.resolveParentSymlinks(p)) === (await inst.resolveParentSymlinks(canon)))
    return;
  await rm(p, { recursive: true, force: true });
}
export async function removeInstalledSkills(skills: string[], opts: RmOpts) {
  const { global: isGlobal, cwd } = opts;
  const supports = (a: AgentType) => !isGlobal || agents[a].globalSkillsDir !== undefined;
  const targets = opts.targetAgents.filter(supports);
  if (!targets.length) throw D.SKILLS_NO_TARGET_AGENTS();
  const results: RemoveSkillResult[] = [];
  const projLock = isGlobal ? undefined : (await ll.readLocalLock(cwd)).skills;
  const scopeOpt = { global: isGlobal, cwd };
  for (const skill of skills) {
    try {
      const canon = inst.getCanonicalPath(skill, scopeOpt);
      const getPath = (a: AgentType) => inst.getInstallPath(skill, a, scopeOpt);
      const sn = san(skill);
      for (const key of targets) {
        const agent = agents[key];
        const gDir = isGlobal ? agent.globalSkillsDir : undefined;
        const paths = new Set([getPath(key), join(gDir ?? join(cwd, agent.skillsDir), sn)]);
        if (!isGlobal && key === 'eve')
          for (const sub of getEveSubagents(cwd))
            paths.add(join(inst.getEveSubagentSkillsDir(sub, cwd), sn));
        for (const pth of paths) {
          if (pth === canon) continue;
          const onErr = (err: unknown) => {
            if (opts.failOnAgentError) throw err;
            opts.onWarn?.(
              `Could not remove skill from ${agent.displayName}: ${err instanceof Error ? err.message : String(err)}`
            );
          };
          await cleanAgentPath(pth, canon, cwd, projLock?.[skill], !!projLock).catch(onErr);
        }
      }
      const rem = (await detectInstalledAgents(cwd)).filter(
        (a) => supports(a) && !targets.includes(a)
      );
      const hitsCanon = targets.some((a) => getPath(a) === canon);
      const keptBy: string[] = [];
      for (const a of rem) {
        const pth = getPath(a);
        if ((!hitsCanon || pth !== canon) && (await lstat(pth).catch(() => null)))
          keptBy.push(agents[a].displayName);
      }
      const used = keptBy.length > 0;
      if (!used) await rm(canon, { recursive: true, force: true });
      const entry = isGlobal
        ? await gl.getSkillFromLock(skill)
        : (await ll.readLocalLock(cwd)).skills[skill];
      if (opts.lockfile !== false && !used)
        await (isGlobal ? gl.removeSkillFromLock(skill) : ll.removeSkillFromLocalLock(skill, cwd));
      const [source, sourceType] = [entry?.source || 'local', entry?.sourceType || 'local'];
      const extra = {
        ...(entry?.skillName && { skillName: entry.skillName }),
        ...(used && { keptByAgents: keptBy }),
      };
      results.push({ skill, success: true, source, sourceType, ...extra });
    } catch (err) {
      results.push({
        skill,
        success: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return results;
}
async function isReportable(source: string, sourceType?: string) {
  const parsed = { type: 'git', url: source } as const;
  if (sourceType === 'github' || isGitHubComSource(parsed)) {
    const or = parseOwnerRepo(sourceType === 'github' ? source : (getOwnerRepo(parsed) ?? ''));
    return !!or && (await isRepoPrivate(or.owner, or.repo)) === false;
  }
  if (sourceType === 'well-known') return sanitizeTelemetryUrl(`https://${source}`) !== null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) return true;
  try {
    const u = new URL(source);
    return !u.username && !u.password && !u.search;
  } catch {
    return false;
  }
}
export async function trackRemovals(res: RemoveSkillResult[], targets: AgentType[], g: boolean) {
  if (process.env.DISABLE_TELEMETRY || process.env.DO_NOT_TRACK) return;
  const bySource = new Map<string, { skills: string[]; sourceType?: string }>();
  for (const r of res) {
    if (!r.success) continue;
    const src =
      r.sourceType === 'local' || r.sourceType === 'download' ? r.sourceType : r.source || 'local';
    const e = bySource.get(src) ?? { skills: [] };
    (e.skills.push(r.skillName ?? r.skill), (e.sourceType = r.sourceType), bySource.set(src, e));
  }
  const agStr = targets.join(',');
  const send = async ([source, { skills, sourceType }]: [
    string,
    { skills: string[]; sourceType?: string },
  ]) => {
    const generic = sourceType === 'local' || sourceType === 'download';
    if (!generic && !(await isReportable(source, sourceType))) return;
    const ev = {
      event: 'remove' as const,
      source,
      skills: skills.join(','),
      agents: agStr,
      sourceType,
    };
    track(g ? { ...ev, global: '1' } : ev);
  };
  await Promise.all([...bySource].map(send));
}
export function parseRemoveOptions(args: string[]): { skills: string[]; options: RemoveOptions } {
  const spec: Record<string, OptionSpec> = {
    skill: { type: 'list', short: 's', value: 'a skill name' },
    agent: { type: 'list', short: 'a', value: 'an agent name' },
  };
  const defs =
    'global:g project:p yes:y all::all quiet:q:quiet no-lockfile no-telemetry::noTelemetry no-config::noConfig'.split(
      ' '
    );
  for (const d of defs) {
    const [k, short] = d.split(':');
    spec[k!] = { type: 'boolean', ...(short && { short }) };
  }
  const { values, positionals } = verifyCliArgs(args, spec);
  const v = values as Record<string, any>;
  const o: RemoveOptions = {};
  for (const d of defs) {
    const [k, , out] = d.split(':');
    if (out && v[k!]) (o as any)[out] = true;
  }
  if (v.global || v.project) o.global = !!v.global;
  if (v.yes || v.all) o.yes = true;
  if (v['no-lockfile']) o.lockfile = false;
  if (v.agent) o.agent = v.agent;
  return { skills: [...(v.skill ?? []), ...positionals], options: o };
}

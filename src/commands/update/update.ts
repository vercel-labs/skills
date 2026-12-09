import { constants, existsSync, lstatSync, readdirSync, realpathSync, type Dirent } from 'fs';
import { access } from 'fs/promises';
import { basename, dirname, join, relative, sep } from 'path';
import * as p from '@clack/prompts';
import * as gLock from '../../lock/global.ts';
import * as lLock from '../../lock/local.ts';
import * as src from './source.ts';
import * as git from '../../sources/git.ts';
import * as disc from '../../skills/discovery.ts';
import * as blob from '../../sources/blob.ts';
import * as tgt from '../add/targets.ts';
import * as pipe from '../add/pipeline.ts';
import * as audit from '../../security/audit.ts';
import * as wk from '../../sources/wellknown.ts';
import * as defs from '../../agents/definitions.ts';
import * as inst from '../../agents/installer.ts';
import * as reloc from './relocation.ts';
import { mapConcurrent } from '../../utils/concurrency.ts';
import { parseSource } from '../../sources/parser.ts';
import { verifyCliArgs } from '../args.ts';
import { diagnostics, warn, withWarnings } from '../../diagnostics.ts';
import { removeCommand } from '../remove.ts';
import { sanitizeMetadata as san, sanitizeName as sn } from '../../skills/sanitize.ts';
import { track } from '../../utils/telemetry.ts';
import type { AgentType, ParsedSource, Skill } from '../../types.ts';
import type { SkillsConfig } from '../../api/types.ts';
import { BOLD as B, CLEAR_LINE, DIM as D, RESET as R, TEXT as T } from '../../ui/color.ts';
import { pruneSkipReason, type PruneLockEntry } from './prune.ts';
type GEntry = gLock.SkillLockEntry;
type LEntry = lLock.LocalSkillLockEntry;
type AnyEntry = GEntry | LEntry;
type LockMap<V = AnyEntry> = Record<string, V>;
type Opts = UpdateCheckOptions;
type WkItem = WellKnownUpdateItem;
type Loc = reloc.DiscoveredSkillLocation;
type LocRes = reloc.SkillLocationResolution;
type AuditMap = Map<Skill, audit.FlaggedSkillAudit>;
type Fetched = Awaited<ReturnType<typeof pipe.fetchSources>>[number];
type Placement = pipe.InstallPlacement;
type Item<E = AnyEntry> = { name: string; entry: E };
type LegacyItem = Item<LEntry> & { source: string };
type DlItem = { name: string; e: AnyEntry; hash: string };
type RecDl = (i: DlItem, sp: string, h: string) => Promise<void>;
type Counts = { successCount: number; failCount: number };
type Out = { ok: boolean; failed: string[]; error?: string };
type Ctx = [boolean, Opts, Counts, Set<string>, ReturnType<typeof plResolver>, LockMap];
type CloneData = [string, AnyEntry, string, Skill[], Loc[], LocRes, string?, string?];
type Mode = 'update' | 'check';
type Co = { tree?: blob.RepoTree; dir?: string; note?: string; cs?: string; err?: 1 | 2 };
const log = (...a: unknown[]) => console.log(...a);
const logD = (s: string) => log(`${D}${s}${R}`);
const logT = (s: string) => log(`${T}${s}${R}`);
const isGit = (t: string) => t === 'github' || t === 'gitlab' || t === 'git';
const isEnoent = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';
const srcName = (i: { name: string; skillName?: string }) => i.skillName ?? i.name;
const lockAs = <T extends Skill>(s: T, n: string, s0?: string) => (s0 ? pipe.renameSkill(s, n) : s);
const wSk = (n: string, r: string) =>
  warn(diagnostics.SKILLS_SKILL_SKIPPED({ path: san(n), reason: r }));
const mdPath = (r: string, d: string) => join(relative(r, d), 'SKILL.md').split(sep).join('/');
const outOf = (r: pipe.TargetInstallResult[]): Out => ({
  ok: r.some((x) => x.success),
  failed: r.filter((x) => !x.success).map((x) => `${x.agent}: ${x.error}`),
});
const iNames = async (g: boolean) =>
  new Set((await inst.listInstalledSkills({ global: g })).map((s) => s.name));
const readLock = async (g: boolean): Promise<LockMap> =>
  g ? (await gLock.readSkillLock()).skills : (await lLock.readLocalLock()).skills;
const gitKey = (e: AnyEntry) => `${e.sourceType}\n${e.sourceUrl || e.source}\n${e.ref ?? ''}`;
const logFetch = (n: number) => n > 0 && logD(`Fetching ${n} source${n === 1 ? '' : 's'}…`);
const pushM = <T>(m: Map<string, T[]>, k: string, v: T) => m.get(k)?.push(v) ?? m.set(k, [v]);
const addS = (m: Map<string, Set<string>>, k: string, v: string) =>
  (m.get(k) ?? m.set(k, new Set()).get(k)!).add(v);
const logSrc = (s: string) =>
  process.stdout.write(`${CLEAR_LINE}${D}Checking skills from source: ${s}${R}\n`);
const subOf = (e: AnyEntry, g: boolean) => (!g && 'subagents' in e ? e.subagents : undefined);
const withDir = <T>(d: string, fn: () => Promise<T>) => fn().finally(() => git.cleanupTempDir(d));
function realOr(x: string) {
  try {
    return realpathSync(x);
  } catch (e) {
    return isEnoent(e) ? '' : null;
  }
}
const within = (r: string, x: string) => {
  const p1 = realOr(x);
  return !!p1 && (p1 === r || p1.startsWith(r + sep));
};
const isSkillWithin = (r: string, d: string) => within(r, d) && within(r, join(d, 'SKILL.md'));
function occupied(x: string) {
  try {
    return (lstatSync(x), true);
  } catch (e) {
    return !isEnoent(e);
  }
}
const groupBy = <T>(xs: T[], k: (x: T) => string) =>
  xs.reduce((m, x) => (pushM(m, k(x), x), m), new Map<string, T[]>());
const countNames = (ss: Skill[]) =>
  ss.reduce((m, s) => m.set(sn(s.name), (m.get(sn(s.name)) ?? 0) + 1), new Map<string, number>());
function hasProjectParent(p0: string, proj: string) {
  for (let cur = dirname(p0); ; cur = dirname(cur)) {
    const r = realOr(cur);
    if (r) return r === proj || r.startsWith(proj + sep);
    if (r === null || occupied(cur) || dirname(cur) === cur) return false;
  }
}
function plResolver(global: boolean) {
  let pr: Promise<AgentType[]> | undefined;
  return async (subs?: string[], installMode?: 'copy'): Promise<Placement> => {
    const get = () => tgt.nonInteractiveTargetAgents(undefined, { preferEve: !global });
    pr ??= get().then((d) => tgt.skipAgentsWithoutGlobalDir(d, { global }));
    let list = await pr;
    const hasSub = !global && !!subs?.length;
    if (hasSub && !list.includes('eve')) list = [...list, 'eve'];
    const subs0 = hasSub ? subs.map((s) => s || undefined) : [undefined];
    const targets = tgt.buildInstallTargets(list, subs0);
    const mode = installMode ?? tgt.defaultInstallMode(targets, global);
    return { global, targets, mode, createMissingAgentRoot: (a) => hasSub && a === 'eve' };
  };
}
function reportInst(st: Counts, name: string, out: Out) {
  const [safe, ok] = [san(name), out.ok && !out.error];
  out.failed.forEach((f) => log(`  ${D}✗ ${f}${R}`));
  const err = out.error ? `: ${out.error}` : '';
  log(ok ? `  ${T}✓${R} Updated ${safe}` : `  ${D}✗ Failed to update ${safe}${err}${R}`);
  ok ? st.successCount++ : st.failCount++;
}
async function instFetched(s: Fetched, n: string, s0: string | undefined, pl: Placement) {
  logT(`Updating ${san(n)}…`);
  const select = async (ss: Skill[]) => ss.map((x) => lockAs(x, n, s0));
  return pipe.installFetched(s, { skills: [s0 ?? n], placement: pl, select });
}
async function approveFlagged(ss: Skill[], flagged: AuditMap, o: Opts) {
  const prompt = !o.yes && Boolean(process.stdin.isTTY);
  const message = (n: string) => `Install the update for ${n} anyway?`;
  const onDecline = (n: string) => log(`  ${D}Skipped ${n}${R}`);
  const opt = { prompt, message, onDecline };
  for (const s of ss) if (!(await audit.confirmFlaggedSkill(flagged.get(s), opt))) return false;
  return true;
}
type AuditIn = { parsed: ParsedSource; skills: Skill[] }[];
const auditSkills = (s: AuditIn, o: Opts): Promise<AuditMap> =>
  o.bypassAudit || !s.length ? Promise.resolve(new Map()) : audit.findFlaggedAudits(s);
export type UpdateScope = 'project' | 'global' | 'both';
export interface UpdateCheckOptions {
  global?: boolean;
  project?: boolean;
  yes?: boolean;
  prune?: boolean;
  discover?: boolean;
  bypassAudit?: boolean;
  audit?: boolean;
  noTelemetry?: boolean;
  noConfig?: boolean;
  config?: SkillsConfig;
  source?: string;
  skills?: string[];
  reportOutdated?: (name: string, compareUrl?: string) => void;
}
export function parseUpdateOptions(args: string[]): Opts {
  const b = { type: 'boolean' as const };
  const sh = (short: string) => ({ ...b, short });
  const ks = 'prune discover bypass-audit audit no-telemetry no-config'.split(' ');
  const bs = Object.fromEntries(ks.map((k) => [k, b]));
  const sOpt = { type: 'string' as const, value: 'a skill source', single: true };
  const shMap = { global: sh('g'), project: sh('p'), yes: sh('y'), source: sOpt };
  const { values, positionals } = verifyCliArgs(args, { ...bs, ...shMap });
  const out: Record<string, unknown> = positionals.length ? { skills: positionals } : {};
  for (const [k, v] of Object.entries(values))
    if (v) out[k.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] = v;
  return out as Opts;
}
export function hasProjectSkills(cwd?: string): boolean {
  const dir = cwd || process.cwd();
  if (existsSync(join(dir, 'skills-lock.json'))) return true;
  const sd = join(dir, '.agents', 'skills');
  const ok = (e: Dirent) => e.isDirectory() && existsSync(join(sd, e.name, 'SKILL.md'));
  try {
    return readdirSync(sd, { withFileTypes: true }).some(ok);
  } catch {
    return false;
  }
}
export async function resolveUpdateScope(o: Opts): Promise<UpdateScope> {
  if (o.skills?.length) return o.global ? 'global' : o.project ? 'project' : 'both';
  if (o.global || o.project)
    return o.global && o.project ? 'both' : o.global ? 'global' : 'project';
  if (o.config?.scope) return o.config.scope;
  if (o.yes || !process.stdin.isTTY) return hasProjectSkills() ? 'project' : 'global';
  const opts = ['project:Project:current', 'global:Global:home', 'both:Both:'].map((r) => {
    const [value, label, d] = r.split(':') as [UpdateScope, string, string];
    return { value, label, hint: d ? `Update skills in ${d} directory` : 'Update all skills' };
  });
  const scope = await p.select({ message: 'Update scope', options: opts });
  return p.isCancel(scope) ? (p.cancel('Cancelled'), process.exit(0)) : (scope as UpdateScope);
}
export function matchesSkillFilter(name: string, filter?: string[]): boolean {
  return !filter?.length || filter.some((f) => f.toLowerCase() === name.toLowerCase());
}
export interface SkippedSkill {
  name: string;
  reason: string;
  sourceUrl: string;
  sourceType: string;
  ref?: string;
}
export function getSkipReason({ sourceType: t, skillPath, skillFolderHash }: GEntry): string {
  if (t === 'local') return 'Local path';
  if (t === 'git') return 'Git URL';
  if (t === 'well-known') return 'Well-known skill';
  if (!skillPath) return 'No skill path recorded';
  return skillFolderHash ? 'No version tracking' : 'Private or deleted repo';
}
export function getInstallSource(s: SkippedSkill): string {
  const u = s.sourceType === 'well-known' ? s.sourceUrl.split('/.well-known/')[0]! : s.sourceUrl;
  return src.formatSourceInput(u, s.ref);
}
export function printSkippedSkills(skipped: SkippedSkill[]): void {
  if (!skipped.length) return;
  log();
  logD(`${skipped.length} skill(s) cannot be checked automatically:`);
  for (const [source, skills] of groupBy(skipped, getInstallSource)) {
    log(`  ${T}•${R} ${skills.map((s) => san(s.name)).join(', ')} ${D}(${skills[0]!.reason})${R}`);
    log(`    ${D}To update: ${T}npx skills add ${source} -g -y${R}`);
  }
}
const getProjectSkills = (locked: LockMap<LEntry>, o: Opts): LegacyItem[] =>
  Object.entries(locked).flatMap(([name, entry]) => {
    const t = entry.sourceType;
    const ok = t !== 'node_modules' && t !== 'local' && matchesSkillFilter(name, o.skills);
    const keep = ok && src.matchesUpdateSource(entry, o.source);
    return keep ? [{ name, source: entry.sourceUrl || entry.source, entry }] : [];
  });
export async function promptDeletions(
  source: string,
  del: string[],
  g: boolean,
  o: Opts,
  locks?: LockMap<PruneLockEntry>,
  co?: string
): Promise<void> {
  const byF = (n: string) => matchesSkillFilter(n, o.skills);
  const bySrc = (n: string) =>
    !!locks?.[n] && src.matchesUpdateSource(locks[n]!, o.source) && byF(n);
  if (o.source !== undefined && locks) del = del.filter(bySrc);
  else if (o.prune && o.skills?.length) del = del.filter(byF);
  if (!del.length) return;
  log();
  log(
    `${D}Warning:${R} The following skills from ${D}${source}${R} appear to have been deleted upstream:`
  );
  del.forEach((s) => log(`  ${D}•${R} ${s}`));
  const rm = (n: string, strict = false) => {
    log(`${D}Removing${R} ${strict ? san(n) : n}…`);
    return removeCommand([n], { yes: true, global: g, ...(strict && { failOnAgentError: true }) });
  };
  if (o.prune) {
    for (const n of del) {
      const r = await pruneSkipReason(n, g, locks, co);
      r ? wSk(n, `cannot prune: ${r}`) : await rm(n, true);
    }
    return;
  }
  const tipMsg = `  ${D}Tip: To remove verified deleted skills, run${R} ${T}npx skills update -p --prune${R}`;
  const tip = () => !g && co && log(tipMsg);
  if (o.yes || !process.stdin.isTTY)
    return (logD('Skipping deletion in non-interactive mode.'), void tip());
  const ok = await p.confirm({
    message: 'Would you like to remove the local copies of these deleted skills?',
  });
  if (ok && !p.isCancel(ok)) for (const s of del) await rm(s);
  else if (!p.isCancel(ok)) tip();
}
export async function checkAndPromptForDeletions(
  source: string,
  allL: string[],
  locks: LockMap<PruneLockEntry>,
  g: boolean,
  o: Opts,
  discovered: Loc[],
  co?: string
): Promise<LocRes> {
  const res = reloc.resolveSkillLocations(allL, locks, discovered);
  if (res.ambiguousSkills.length) {
    log();
    const msg = `Multiple current paths match these skills from ${D}${source}${R}; skipping them rather than deleting or migrating the wrong skill:`;
    log(`${D}Warning:${R} ${msg}`);
    res.ambiguousSkills.forEach((n) => log(`  ${D}•${R} ${san(n)}`));
  }
  await promptDeletions(source, res.deletedSkills, g, o, locks, co);
  return res;
}
export interface WellKnownUpdateItem {
  name: string;
  skillName?: string;
  digest: string;
  subagents?: string[];
}
export type WellKnownCheckResult =
  | { status: 'error' }
  | { status: 'current'; newSkills: string[] }
  | { status: 'changed'; changedSkills: string[]; removedSkills: string[]; newSkills: string[] };
export async function checkWellKnownForUpdates(
  baseUrl: string,
  items: WkItem[],
  lockedNames: ReadonlySet<string> = new Set(items.map(srcName)),
  byArtUrl?: ReadonlyMap<string, ReadonlySet<string>>
): Promise<WellKnownCheckResult> {
  const wp = wk.wellKnownProvider;
  const index = await wp.fetchIndex(baseUrl, { updateCheck: true }).catch(() => null);
  if (!index) return { status: 'error' };
  const byName = new Map(index.entries.map((e) => [e.name, e]));
  const removedSkills: string[] = [];
  const changedSkills: string[] = [];
  const needs: WkItem[] = [];
  for (const i of items) {
    const e = byName.get(srcName(i));
    if (!e) removedSkills.push(i.name);
    else if (e.version !== '0.2.0') needs.push(i);
    else if (!i.digest || e.digest !== i.digest) changedSkills.push(i.name);
  }
  const isNew = (e: (typeof index.entries)[number]) =>
    !lockedNames.has(e.name) && !byArtUrl?.get(wk.wellKnownEntrySourceUrl(e))?.has(e.name);
  const newSkills = index.entries.filter(isNew).map((e) => e.name);
  if (needs.length) {
    const tracked = new Set(needs.map(srcName));
    const inc = new Set<string>();
    const isErr = diagnostics.SKILLS_WELLKNOWN_FILE_FETCH_FAILED.is;
    const get1 = (e: (typeof index.entries)[number]) =>
      wp.fetchSkillByEntry(e).catch((err) => (isErr(err) && inc.add(e.name), null));
    const list = await Promise.all(index.entries.filter((e) => tracked.has(e.name)).map(get1));
    const skills = list.filter((s): s is NonNullable<typeof s> => s !== null);
    if (!skills.length) return { status: 'error' };
    const digests = new Map(skills.map((s) => [s.installName, wk.computeWellKnownSkillDigest(s)]));
    for (const i of needs) {
      const k = srcName(i);
      const d = digests.get(k);
      if (!inc.has(k) && (!d || !i.digest || d !== i.digest)) changedSkills.push(i.name);
    }
  }
  return changedSkills.length || removedSkills.length
    ? { status: 'changed', changedSkills, removedSkills, newSkills }
    : { status: 'current', newSkills };
}
export async function processWellKnownUpdates(
  groups: Map<string, WkItem[]>,
  g: boolean,
  o: Opts,
  lockedSkills: LockMap = {}
) {
  const st = { successCount: 0, failCount: 0, changed: false };
  if (!groups.size) return st;
  const entries = [...groups];
  const colKey = (u: string) => {
    const x = URL.parse(u);
    return x ? x.origin + x.pathname.replace(/\/$/, '') : u;
  };
  const lockedNames = new Map<string, Set<string>>();
  const byArt = new Map<string, Set<string>>();
  for (const [name, e] of Object.entries(lockedSkills)) {
    if (e?.sourceType !== 'well-known') continue;
    const col = g ? ('sourceBaseUrl' in e ? e.sourceBaseUrl : undefined) : e.sourceUrl;
    if (col) addS(lockedNames, colKey(col), e.skillName ?? name);
    if (g && e.sourceUrl) addS(byArt, e.sourceUrl, e.skillName ?? name);
  }
  const printNew = (url: string, ns: string[]) => {
    if (!ns.length) return;
    const names = ns.map(san);
    log(`  ${D}${ns.length} new skill(s) available from this source:${R} ${names.join(', ')}`);
    log(
      `    ${D}To install: ${T}npx skills add ${url} --skill ${names.join(' ')}${g ? ' -g' : ''}${R}`
    );
  };
  logFetch(entries.length);
  const results = await mapConcurrent(entries, ([u, xs]) =>
    checkWellKnownForUpdates(u, xs, lockedNames.get(colKey(u)), byArt)
  );
  const pending: [string, Map<string, WkItem>, string[]][] = [];
  for (const [i, [url, items]] of entries.entries()) {
    logSrc(url);
    const res = results[i]!;
    if (res.status === 'error') log(`  ${D}✗ Failed to check skills from ${url}${R}`);
    else if (res.status === 'current') printNew(url, res.newSkills);
    else {
      st.changed = true;
      await promptDeletions(url, res.removedSkills, g, o);
      printNew(url, res.newSkills);
      if (!res.changedSkills.length) continue;
      if (o.reportOutdated) res.changedSkills.forEach((n) => o.reportOutdated!(n));
      else pending.push([url, new Map(items.map((x) => [x.name, x])), res.changedSkills]);
    }
  }
  const toSpec = ([u, m, ns]: (typeof pending)[number]) => {
    const skills = ns.map((n) => (m.has(n) ? srcName(m.get(n)!) : n));
    return { parsed: parseSource(u), skills };
  };
  const fetched = await pipe.fetchSources(pending.map(toSpec));
  const plFor = plResolver(g);
  for (const [i, [url, byName, names]] of pending.entries()) {
    const source = fetched[i]!;
    for (const name of names) {
      const item: WkItem = byName.get(name) ?? { name, digest: '' };
      const pl = await plFor(g ? undefined : item.subagents);
      const out = await instFetched(source, item.name, item.skillName, pl);
      if (g) await pipe.recordGlobalWellKnownLock(url, out.installed);
      else await pipe.recordProjectLock(source, out.installed);
      reportInst(st, name, { ok: out.installed.length > 0, ...out });
    }
    await pipe.releaseSource(source);
  }
  return st;
}
async function processDl(items: DlItem[], g: boolean, o: Opts, rec: RecDl) {
  const st = { successCount: 0, failCount: 0, upToDateCount: 0 };
  if (!items.length) return st;
  const groups = [...groupBy(items, (i) => i.e.sourceUrl!)];
  const toSpec = ([url, grp]: (typeof groups)[number]) => {
    const skills = grp.map((x) => x.e.skillName ?? x.name);
    return { parsed: { type: 'download' as const, url }, skills, fullDepth: true };
  };
  const fetched = await pipe.fetchSources(groups.map(toSpec));
  const [onDisk, plFor] = [await iNames(g), plResolver(g)];
  for (const [i, [url, group]] of groups.entries()) {
    const source = fetched[i]!;
    logSrc(url);
    if (!source.resolved) {
      st.failCount += group.length;
      log(`  ${D}✗ Failed to check skills from ${url}: ${source.error}${R}`);
      continue;
    }
    const [res, root] = [source.resolved, source.resolved.rootDir!];
    const check1 = async (item: DlItem) => {
      const { name, e } = item;
      const named = res.skills.filter((s) => s.name === (e.skillName ?? name));
      const skill =
        named.find((s) => pipe.downloadSkillPath(root, s.path) === e.skillPath) ?? named[0];
      if (!skill)
        return (st.failCount++, log(`  ${D}✗ ${san(name)} is no longer in this download${R}`));
      const locked = lockAs(skill, name, e.skillName);
      const hash = await pipe.sourceSkillHash(locked);
      if (hash === item.hash && onDisk.has(name)) return void st.upToDateCount++;
      if (o.reportOutdated) return o.reportOutdated(name);
      logT(`Updating ${san(name)}…`);
      const pl = await plFor(subOf(e, g), e.installMode);
      const out = outOf(await pipe.installToTargets(res, [locked], pl));
      if (out.ok) await rec(item, pipe.downloadSkillPath(root, skill.path), hash);
      reportInst(st, name, out);
    };
    const run = async () => {
      for (const x of group) await check1(x);
    };
    await run().finally(() => pipe.releaseSource(source));
  }
  return st;
}
function newSkillCtx(e: AnyEntry, ls: LockMap, g: boolean, rs?: Iterable<string>) {
  const match = (o: AnyEntry) =>
    rs ? gitKey(o) === gitKey(e) : o.source === e.source && o.ref === e.ref;
  const es = Object.entries(ls).filter(([, v]) => match(v));
  const plKey = (v: AnyEntry) =>
    JSON.stringify([v.installMode ?? 'default', g ? [] : [...(subOf(v, false) ?? [])].sort()]);
  const pls = new Set(es.map(([, v]) => plKey(v)));
  const names = new Set([...Object.keys(ls).map(sn), ...es.map(([n, v]) => sn(v.skillName ?? n))]);
  const sps = es.flatMap(([, { skillPath: x }]) => (x ? [x.replaceAll('\\', '/')] : []));
  return { pls, names, paths: new Set([...(rs ?? []), ...sps]) };
}
function printNewGitTip(source: string, ns: string[], g: boolean) {
  if (!ns.length) return;
  const names = ns.map(san).filter(Boolean);
  const shown = names.slice(0, 5);
  const extra = names.length - shown.length;
  const list = shown.length ? ` ${shown.join(', ')}${extra > 0 ? `, and ${extra} more` : ''}` : '';
  const ind = g ? '  ' : '';
  const lbl = `${ns.length} new skill${ns.length === 1 ? '' : 's'} available`;
  if (!g) log();
  log(`${ind}${D}${lbl} from ${san(source)}${list ? ':' : ''}${R}${list}`);
  log(
    `${ind}  ${D}Tip: To install new skills, run${R} ${T}npx skills update ${g ? '-g' : '-p'} --discover${R}`
  );
}
function findNewTree(tree: blob.RepoTree, e: GEntry, ls: LockMap<GEntry>, disk: Set<string>) {
  const ctx = newSkillCtx(e, ls, true);
  const sps = ctx.pls.size > 1 ? [] : blob.findSkillMdPaths(tree);
  if (!sps.length) return [];
  const low = new Set([...ctx.paths].map((x) => x.toLowerCase()));
  if (sps.some((x) => x.toLowerCase() === 'skill.md')) return low.has('skill.md') ? [] : [''];
  const dirs = [...ctx.paths].flatMap((x) =>
    dirname(x) === '.' ? [] : [sn(basename(dirname(x)))]
  );
  const known = new Set([...ctx.names, ...[...disk].map(sn), ...dirs]);
  const hasLock = tree.tree.some((i) => i.type === 'blob' && i.path === 'skills-lock.json');
  const found: string[] = [];
  for (const sp of sps) {
    const norm = sp.replaceAll('\\', '/');
    const inProj = hasLock && defs.AGENT_PROJECT_SKILL_DIRS.some((d) => norm.startsWith(`${d}/`));
    if (low.has(norm.toLowerCase()) || inProj) continue;
    const n = basename(dirname(norm));
    if (!known.has(sn(n))) (known.add(sn(n)), found.push(n));
  }
  return found;
}
async function handleNew(sc: Ctx, cd: CloneData) {
  const [g, o, st, onDisk, , cur] = sc;
  const [dir, first, source, discovered, , res, , commit] = cd;
  if (!isGit(first.sourceType)) return false;
  const locks = o.discover ? await readLock(g) : cur;
  const ctx = newSkillCtx(first, locks, g, res.resolvedPaths.values());
  if (!o.discover && ctx.pls.size > 1) return false;
  const scan = () => disc.discoverSkills(dir, undefined, { includeDuplicateNames: true });
  const cands = o.discover ? await scan() : await withWarnings(undefined, scan).catch(() => []);
  const root = realpathSync(dir);
  const notL = (s: Skill) => !ctx.names.has(sn(s.name)) && !ctx.paths.has(mdPath(dir, s.path));
  const unseen = cands.filter((s) => !disc.isInternalSkill(s.metadata) && notL(s));
  if (!o.discover) {
    const [counts, disk] = [countNames(cands), new Set([...onDisk].map(sn))];
    const isOk = (s: Skill) =>
      !disk.has(sn(s.name)) && counts.get(sn(s.name)) === 1 && isSkillWithin(root, s.path);
    const found = unseen.filter(isOk).map((s) => s.name);
    printNewGitTip(source, found, g);
    return found.length > 0;
  }
  const newCommit = commit ?? (g ? ((await git.getHeadCommit(dir)) ?? undefined) : undefined);
  const [counts, cwd, sub] = [countNames(discovered), process.cwd(), subOf(first, g)];
  const proj = realpathSync(cwd);
  const resolved: pipe.ResolvedSkills = { skills: cands, tempDir: dir, blobResult: null };
  const pl = await plResolver(g)(sub, first.installMode);
  const tryNew = async (skill: Skill) => {
    const [name, sp] = [sn(skill.name), mdPath(dir, skill.path)];
    const sk = (r: string) => wSk(skill.name, r);
    const ip = (a: AgentType, s0?: string) =>
      inst.getInstallPath(skill.name, a, { global: g, eveSubagent: s0 });
    const canon = inst.getCanonicalPath(skill.name, { global: g });
    const wPaths = [canon, ...pl.targets.map((t) => ip(t.agent, t.subagent))];
    const paths = new Set(wPaths);
    for (const c of Object.values(defs.agents)) {
      const d0 = g ? c.globalSkillsDir : join(cwd, c.skillsDir);
      if (d0) paths.add(join(d0, name));
    }
    if (!g) defs.getEveSubagents().forEach((s) => paths.add(ip('eve', s)));
    if (ctx.pls.size > 1)
      return sk('tracked skills from this source have different install placements');
    if (counts.get(name) !== 1) return sk('multiple discovered skills have the same install name');
    if (!isSkillWithin(root, skill.path)) return sk('the source resolves outside the repository');
    if (!g && wPaths.some((x) => !hasProjectParent(x, proj)))
      return sk('an install path resolves outside the project or cannot be inspected');
    if ([...paths].some(occupied)) return sk('an install path already exists');
    const isGh = g && first.sourceType === 'github';
    const hash = await (isGh ? git.getGitTreeHash(dir, sp) : pipe.sourceSkillHash(skill)).catch(
      () => null
    );
    if (!hash) return sk('the source content cannot be verified');
    try {
      await access(g ? gLock.getSkillLockPath() : lLock.getLocalLockPath(), constants.W_OK);
      const out = outOf(await pipe.installToTargets(resolved, [skill], pl));
      out.failed.forEach((f) => sk(san(f)));
      if (!out.ok) return void st.failCount++;
      const { source: s0, sourceType, sourceUrl, ref, installMode } = first;
      const rec = { source: s0, sourceType, sourceUrl, ref, commit: newCommit, skillPath: sp };
      const m = installMode ? { installMode } : {};
      const plug = skill.pluginName && san(skill.pluginName);
      const gl = { ...rec, ...m, sourceUrl: sourceUrl!, skillFolderHash: hash, pluginName: plug };
      const ll = { ...rec, ...m, computedHash: hash, ...(sub && { subagents: sub }) };
      await (g ? gLock.addSkillToLock(skill.name, gl) : lLock.addSkillToLocalLock(skill.name, ll));
      log(`  ${T}✓${R} Installed new skill ${san(skill.name)}`);
      st.successCount++;
    } catch (err) {
      st.failCount++;
      sk(`installation or lock update failed: ${san(String(err))}`);
    }
  };
  for (const s of unseen) await tryNew(s);
  return false;
}
async function applyProjClone(sc: Ctx, cd: CloneData, items: Item<LEntry>[]) {
  const [, o, st, onDisk, plFor] = sc;
  const [dir, , , discovered, locs, res, cloneSrc, commit] = cd;
  const deleted = new Set(res.deletedSkills);
  const skillAt = new Map(discovered.map((s, i) => [locs[i]!.skillPath, s]));
  const resolved: pipe.ResolvedSkills = { skills: discovered, tempDir: dir, blobResult: null };
  const pending: [string, LEntry, string, Skill, string | null][] = [];
  let upToDate = 0;
  for (const { name, entry } of items) {
    const sp = deleted.has(name) ? undefined : res.resolvedPaths.get(name);
    const cur = sp && skillAt.get(sp);
    if (!sp || !cur) continue;
    const locked = lockAs(cur, name, entry.skillName);
    const hash = await pipe.sourceSkillHash(locked).catch(() => null);
    const changed = sp !== entry.skillPath || hash !== entry.computedHash;
    if (!changed && onDisk.has(name)) {
      upToDate++;
      const canPin = commit && !entry.commit && !o.reportOutdated;
      if (canPin && (await findRestorable(dir, name, entry, commit)))
        await lLock.addSkillToLocalLock(name, { ...entry, commit });
    } else if (o.reportOutdated) {
      const cmp = changed ? src.buildGitHubCompareUrl(cloneSrc!, entry.commit, commit) : undefined;
      o.reportOutdated(name, cmp);
    } else pending.push([name, entry, sp, locked, hash]);
  }
  const pSkills = pending.map((x) => x[3]);
  const aIn = pSkills.length ? [{ parsed: parseSource(cloneSrc!), skills: pSkills }] : [];
  const flagged = await auditSkills(aIn, o);
  for (const [name, entry, sp, locked, hash] of pending) {
    if (!(await approveFlagged([locked], flagged, o))) continue;
    logT(`Updating ${san(name)}…`);
    const pl = await plFor(entry.subagents, entry.installMode);
    const out = outOf(await pipe.installToTargets(resolved, [locked], pl));
    const upd = { ...entry, skillPath: sp, computedHash: hash!, commit };
    if (out.ok && hash) await lLock.addSkillToLocalLock(name, upd);
    reportInst(st, name, out);
  }
  return upToDate;
}
async function applyGlobalUpdates(sc: Ctx, updates: [string, GEntry, string][]) {
  const [, o, st, , plFor] = sc;
  logT(`Found ${updates.length} global update(s)`);
  log();
  const installable = updates.flatMap(([name, entry, hash]): [string, GEntry, string, string][] => {
    const url = src.buildUpdateInstallSource(entry);
    if (url) return [[name, entry, hash, url]];
    st.failCount++;
    const msg = `✗ Cannot update ${san(name)}: lock file is missing sourceUrl for this generic Git source`;
    return (log(`  ${D}${msg}${R}`), []);
  });
  const specs = installable.map(([name, e, , url]) => {
    const p0 = parseSource(url, e.sourceType === 'github' ? { githubHost: 'github.com' } : {});
    const subpath = src.lockedSubpathForUpdate(e);
    const fullDepth = src.shouldUseFullDepthForUpdate(e);
    return { parsed: subpath ? { ...p0, subpath } : p0, skills: [e.skillName ?? name], fullDepth };
  });
  const fetched = await pipe.fetchSources(specs);
  const toInstall = installable.map(([n, e], i) => {
    const ss = fetched[i]!.resolved?.skills ?? [];
    return disc.filterSkills(ss, [e.skillName ?? n]).map((s) => lockAs(s, n, e.skillName));
  });
  const auditIn = toInstall.map((skills, i) => ({ parsed: fetched[i]!.parsed, skills }));
  const flagged = await auditSkills(auditIn, o);
  for (const [i, [name, entry, hash]] of installable.entries()) {
    const s = fetched[i]!;
    if (await approveFlagged(toInstall[i]!, flagged, o)) {
      const pl = await plFor(undefined, entry.installMode);
      const out = await instFetched(s, name, entry.skillName, pl);
      const upd = { ...entry, skillFolderHash: hash, commit: s.resolved?.commit };
      if (out.installed.length) await gLock.addSkillToLock(name, upd);
      reportInst(st, name, { ok: out.installed.length > 0, ...out });
    }
    await pipe.releaseSource(s);
  }
}
async function fetchGlobal(e: GEntry, lps: (string | undefined)[], d = false): Promise<Co> {
  let note: string | undefined;
  try {
    if (e.sourceType === 'github' && !d) {
      const tree = await blob.fetchRepoTree(e.source, e.ref, gLock.getGitHubToken);
      if (tree) {
        const paths = new Set(tree.tree.filter((x) => x.type === 'blob').map((x) => x.path));
        if (lps.every((x) => !x || paths.has(x))) return { tree };
        note = 'Skill paths changed; resolving via Git clone';
      } else note = 'GitHub API unavailable; checking via Git clone';
    }
    return { dir: await git.cloneRepo(e.sourceUrl || e.source, e.ref), note };
  } catch {
    return { err: 1 };
  }
}
async function findRestorable(dir: string, name: string, e: LEntry, commit: string) {
  if (!e.skillPath || !disc.isSubpathSafe(dir, e.skillPath)) return;
  const md = join(dir, e.skillPath);
  if (!isSkillWithin(realpathSync(dir), dirname(md))) return;
  const s = src.buildLocalUpdateSource({ ...e, ref: commit });
  let restore: ParsedSource | null;
  try {
    restore = s ? parseSource(s) : null;
  } catch {
    return;
  }
  if (restore?.ref !== commit) return;
  const key = e.skillName ?? name;
  const parsed = { type: 'local' as const, url: dir, localPath: dir, subpath: restore.subpath };
  const { resolved } = await pipe.fetchSource({ parsed, skills: [key] });
  const sel = disc.filterSkills(resolved?.skills ?? [], [key]);
  const m = sel.length === 1 ? sel[0] : undefined;
  if (m?.name === key && join(m.path, 'SKILL.md') === md) return m;
}
async function readLocked(dir: string, locks: LockMap<{ skillPath?: string }>, ns: string[]) {
  const [out, root] = [[] as Skill[], realpathSync(dir)];
  for (const n of ns) {
    const sp = locks[n]?.skillPath;
    const md = sp && disc.isSubpathSafe(dir, sp) ? join(dir, sp) : '';
    const ok = !!md && existsSync(md) && isSkillWithin(root, dirname(md));
    const s = ok ? await disc.parseSkillMd(md) : null;
    if (!s) return null;
    out.push(s);
  }
  return out;
}
export async function pinProjectSkillCommits(names: string[], cwd: string): Promise<number> {
  if (!names.length) return 0;
  const lock = await lLock.readLocalLockForPinning(cwd);
  const canPin = ({ entry: e }: LegacyItem) =>
    isGit(e.sourceType) && e.skillPath && e.computedHash && !e.commit;
  const entries = getProjectSkills(lock.skills, { skills: names }).filter(canPin);
  if (!entries.length) return 0;
  const at = new Map<string, Set<string>>();
  const onDir = (x: string, n = basename(x)) => [basename(x), n].forEach((k) => addS(at, sn(k), x));
  await inst.listInstalledSkills({ global: false, cwd, onSkillDirectory: onDir });
  const groups = [...groupBy(entries, (i) => gitKey(i.entry)).values()];
  const pins = await mapConcurrent(groups, async (group) => {
    const url = src.buildLocalCloneSource(group[0]!.entry);
    const dir = url ? await git.cloneRepo(url, group[0]!.entry.ref).catch(() => null) : null;
    if (!dir) return [];
    return withDir(dir, async () => {
      const commit = await git.getHeadCommit(dir);
      if (!commit) return [];
      const out: Array<{ name: string; entry: LEntry; commit: string }> = [];
      for (const { name, entry } of group) {
        const ps = at.get(sn(name));
        if (!ps) continue;
        const getSt = (x: string) => lLock.getLockedSkillState(name, entry, cwd, x);
        if ((await Promise.all([...ps].map(getSt))).some((s) => s !== 'tracked')) continue;
        const skill = await findRestorable(dir, name, entry, commit);
        const hP = skill && pipe.sourceSkillHash(lockAs(skill, name, entry.skillName));
        if ((await hP?.catch(() => null)) === entry.computedHash) out.push({ name, entry, commit });
      }
      return out;
    });
  });
  return lLock.pinLocalSkillCommits(pins.flat(), cwd);
}
async function updateScopeSkills(g: boolean, o: Opts = {}) {
  const all = await readLock(g);
  const st: Counts = { successCount: 0, failCount: 0 };
  const okE = (n: string, e?: AnyEntry) =>
    !!e && matchesSkillFilter(n, o.skills) && src.matchesUpdateSource(e, o.source);
  const gSel = () =>
    Object.entries(all).flatMap(([name, entry]) =>
      okE(name, entry) ? [{ name, source: entry.source, entry }] : []
    );
  const selected: Array<Item & { source: string }> = g
    ? gSel()
    : getProjectSkills(all as LockMap<LEntry>, o);
  if (g ? !Object.keys(all).length : !selected.length) {
    if (!o.skills && !o.source) {
      logD(g ? 'No global skills tracked in lock file.' : 'No project skills to update.');
      const [p0, f0] = g ? ['', ' -g'] : ['project ', ''];
      log(`${D}Install ${p0}skills with${R} ${T}npx skills add <package>${f0}${R}`);
    }
    return { ...st, count: 0 };
  }
  const wkGroups = new Map<string, WkItem[]>();
  const dlItems: DlItem[] = [];
  const gitItems: Item[] = [];
  const skipped: SkippedSkill[] = [];
  const legacy: LegacyItem[] = [];
  for (const item of selected) {
    const { name, entry: e } = item;
    const { sourceType, skillPath, skillName, wellKnownDigest: digest, sourceUrl, ref } = e;
    const wkUrl = g ? (e as GEntry).sourceBaseUrl : sourceUrl;
    const hash = g ? (e as GEntry).skillFolderHash : (e as LEntry).computedHash;
    if (sourceType === 'well-known' && wkUrl && digest)
      pushM(wkGroups, wkUrl, { name, skillName, digest, subagents: subOf(e, g) });
    else if (sourceType === 'download' && sourceUrl) dlItems.push({ name, e, hash });
    else if (g && (!skillPath || (!hash && !isGit(sourceType)))) {
      const ge = e as GEntry;
      skipped.push({ name, reason: getSkipReason(ge), sourceUrl: ge.sourceUrl, sourceType, ref });
    } else if (!g && !skillPath) legacy.push(item as LegacyItem);
    else gitItems.push({ name, entry: e });
  }
  const wkCount = [...wkGroups.values()].reduce((n, grp) => n + grp.length, 0);
  if (!g) {
    if (!gitItems.length && !wkCount && !dlItems.length) {
      logD('No project skills can be updated in place.');
      return (printLegacyProjectSkills(legacy), { ...st, count: selected.length });
    }
    const cwd = process.cwd();
    const okA = ([t, c]: [string, (typeof defs.agents)[AgentType]]) =>
      !defs.isUniversalAgent(t as AgentType) && existsSync(join(cwd, c.skillsDir.split('/')[0]!));
    const parts = Object.entries(defs.agents)
      .filter(okA)
      .map(([, c]) => c.displayName);
    if (existsSync(join(cwd, '.agents'))) parts.unshift('Universal');
    if (parts.length) logT(`Updating for: ${parts.join(', ')}`);
    logT(`Checking ${gitItems.length + wkCount + dlItems.length} skill(s)…`);
    log();
  }
  const wkRes = await processWellKnownUpdates(wkGroups, g, o, all);
  const saveDl: RecDl = (i, skillPath, h) => {
    const gl = { ...(i.e as GEntry), skillPath, skillFolderHash: h };
    const ll = { ...(i.e as LEntry), skillPath, computedHash: h };
    return g ? gLock.addSkillToLock(i.name, gl) : lLock.addSkillToLocalLock(i.name, ll);
  };
  const dlRes = await processDl(dlItems, g, o, saveDl);
  st.successCount += wkRes.successCount + dlRes.successCount;
  st.failCount += wkRes.failCount + dlRes.failCount;
  const cur: LockMap = g ? all : (await lLock.readLocalLock()).skills;
  const keyOf = (e: AnyEntry) =>
    o.discover ? gitKey(e) : `${g ? e.source : e.sourceUrl || e.source}\n${e.ref ?? ''}`;
  const toGrp = (items: Item[]) => ({
    items,
    cs: g ? null : src.buildLocalCloneSource(items[0]!.entry),
  });
  const groups = [...groupBy(gitItems, (i) => keyOf(i.entry)).values()].map(toGrp);
  const lockedFor = (first: AnyEntry) =>
    Object.entries(cur).flatMap(([k, e]) => (keyOf(e) === keyOf(first) ? [k] : []));
  const sc: Ctx = [g, o, st, await iNames(g), plResolver(g), cur];
  const globalUpdates: [string, GEntry, string][] = [];
  let upToDate = dlRes.upToDateCount;
  let noticed = false;
  logFetch(g ? groups.length : groups.filter((x) => x.cs !== null).length);
  const checkouts: Co[] = await mapConcurrent(groups, async ({ items, cs }) => {
    const first = items[0]!.entry;
    const lps = lockedFor(first).map((n) => cur[n]?.skillPath);
    if (g) return fetchGlobal(first as GEntry, lps, o.discover);
    if (cs === null) return { err: 2 };
    const dir = await git.cloneRepo(cs, first.ref).catch(() => null);
    return dir === null ? { err: 1 } : { dir, cs };
  });
  for (const [idx, { items }] of groups.entries()) {
    const first = items[0]!.entry;
    const source = g ? first.source : first.sourceUrl || first.source;
    const co = checkouts[idx]!;
    if (g) logSrc(source);
    if (co.err) {
      if (g) log(`  ${D}✗ Failed to check skills from ${source}${R}`);
      else {
        st.failCount += items.length;
        const m1 = `✗ Cannot update ${source}: skills-lock.json is missing sourceUrl for this generic Git source`;
        logD(co.err === 2 ? m1 : `✗ Failed to check for deleted skills from ${source}`);
      }
      continue;
    }
    if (co.tree) {
      for (const { name, entry } of items as Item<GEntry>[]) {
        const latest = blob.getSkillFolderHashFromTree(co.tree, entry.skillPath!);
        if (latest && (latest !== entry.skillFolderHash || !sc[3].has(name)))
          globalUpdates.push([name, entry, latest]);
      }
      if (!o.discover) {
        const f = findNewTree(co.tree, first as GEntry, cur as LockMap<GEntry>, sc[3]);
        printNewGitTip(source, f, true);
      }
      continue;
    }
    const { note, cs } = co;
    const dir = co.dir!;
    if (note) log(`  ${D}${note}${R}`);
    let checked = false;
    await withDir(dir, async () => {
      try {
        const allL = lockedFor(first);
        const locked = !g && !o.discover ? await readLocked(dir, cur, allL) : null;
        const spOf = (n: string) => cur[n]?.skillPath;
        const knownSkillDirs = allL.flatMap((n) => (spOf(n) ? [dirname(spOf(n)!)] : []));
        const dOpt = { fullDepth: true, includeDuplicateNames: true, knownSkillDirs };
        const raw = locked ?? (await disc.discoverSkills(dir, undefined, dOpt));
        const root = realpathSync(dir);
        const discovered = locked ? raw : raw.filter((s) => isSkillWithin(root, s.path));
        const locs = discovered.map((s) => ({ name: s.name, skillPath: mdPath(dir, s.path) }));
        const coDir = g ? undefined : dir;
        const res = await checkAndPromptForDeletions(source, allL, cur, g, o, locs, coDir);
        checked = true;
        if (!g && (res.deletedSkills.length || res.ambiguousSkills.length)) noticed = true;
        const commit = g ? undefined : ((await git.getHeadCommit(dir)) ?? undefined);
        const cd: CloneData = [dir, first, source, discovered, locs, res, cs, commit];
        if (await handleNew(sc, cd)) noticed = true;
        if (!g) upToDate += await applyProjClone(sc, cd, items as Item<LEntry>[]);
        else {
          const deleted = new Set(res.deletedSkills);
          for (const { name, entry } of items as Item<GEntry>[]) {
            const sp = deleted.has(name) ? undefined : res.resolvedPaths.get(name);
            if (!sp) continue;
            const ghH = !entry.skillFolderHash || /^[0-9a-f]{40}$/i.test(entry.skillFolderHash);
            const useT = first.sourceType === 'github' && ghH;
            const hP = useT
              ? git.getGitTreeHash(dir, sp)
              : lLock.computeSkillFolderHash(join(dir, dirname(sp)));
            const latest = await hP;
            const diff = !!latest && (latest !== entry.skillFolderHash || !sc[3].has(name));
            if (sp !== entry.skillPath || diff)
              globalUpdates.push([name, { ...entry, skillPath: sp }, latest ?? '']);
          }
        }
      } catch {
        const m = g
          ? `  ${D}✗ Failed to check skills from ${source}${R}`
          : `${D}✗ Failed to check for deleted skills from ${source}${R}`;
        log(m);
        if (!g && !checked) st.failCount += items.length;
      }
    });
  }
  if (!g) {
    if (upToDate > 0) {
      if (noticed) log();
      const allUp =
        upToDate === gitItems.length + dlItems.length && !wkRes.successCount && !wkRes.failCount;
      if (allUp) logT('✓ All project skills are up to date');
      else logD(`${upToDate} project skill(s) already up to date`);
    }
    printLegacyProjectSkills(legacy);
    return { ...st, count: selected.length };
  }
  if (gitItems.length) process.stdout.write(CLEAR_LINE);
  const checkedCount = gitItems.length + skipped.length + wkCount + dlItems.length;
  const otherChanged = wkRes.changed || dlRes.upToDateCount < dlItems.length;
  if (!checkedCount)
    return (o.skills || o.source || logD('No global skills to check.'), { ...st, count: 0 });
  if (!globalUpdates.length || o.reportOutdated) {
    if (!globalUpdates.length && !otherChanged && !skipped.length)
      logT('✓ All global skills are up to date');
    else globalUpdates.forEach(([name]) => o.reportOutdated?.(name));
  } else await applyGlobalUpdates(sc, globalUpdates);
  printSkippedSkills(skipped);
  return { ...st, count: checkedCount };
}
export async function updateGlobalSkills(o: Opts = {}) {
  const { count: checkedCount, ...r } = await updateScopeSkills(true, o);
  return { ...r, checkedCount };
}
export async function updateProjectSkills(o: Opts = {}) {
  const { count: foundCount, ...r } = await updateScopeSkills(false, o);
  return { ...r, foundCount };
}
async function reportModifiedProjectSkills(o: Opts) {
  const cwd = process.cwd();
  const lock = await lLock.readLocalLock(cwd).catch(() => null);
  if (!lock) return 0;
  const ok = ([n, e]: [string, LEntry]) =>
    matchesSkillFilter(n, o.skills) && src.matchesUpdateSource(e, o.source);
  const entries = Object.entries(lock.skills).filter(ok);
  const list = await inst.listInstalledSkills({ global: false, cwd });
  const at = new Map(list.map((s) => [sn(s.name), s.canonicalPath]));
  const getSt = ([n, e]: [string, LEntry]) => lLock.getLockedSkillState(n, e, cwd, at.get(sn(n)));
  const states = await Promise.all(entries.map(getSt));
  const mod = entries.filter((_, i) => states[i] === 'modified');
  mod.forEach(([name]) => logT(`✎ ${san(name)} has local changes`));
  return mod.length;
}
export function printLegacyProjectSkills(legacy: LegacyItem[]): void {
  if (!legacy.length) return;
  log();
  logD(
    `${legacy.length} project skill(s) cannot be updated automatically (installed before skillPath tracking):`
  );
  const none =
    'reinstall using the original full Git URL; this lock entry only has an ambiguous shorthand.';
  for (const s of legacy) {
    const r = src.buildLocalUpdateSource(s.entry);
    log(`  ${T}•${R} ${san(s.name)}`);
    log(`    ${D}To refresh: ${r ? `${T}npx skills add ${r} -y` : none}${R}`);
  }
}
export async function runUpdate(args: string[] = [], mode: Mode = 'update', config?: SkillsConfig) {
  const o = parseUpdateOptions(args);
  if (config) o.config = config;
  const st = { outdated: 0, modified: 0, ok: 0, fail: 0, found: 0 };
  const report = (n: string, c?: string) => (
    st.outdated++,
    logT(`↑ ${san(n)} has an update`),
    c && log(`  Repository changes: ${c}`)
  );
  if (mode === 'check')
    Object.assign(o, { discover: false, prune: false, yes: true, reportOutdated: report });
  const scope = await resolveUpdateScope(o);
  const hdr =
    o.skills && mode === 'update'
      ? `Updating ${o.skills.join(', ')}…`
      : 'Checking for skill updates…';
  logT(hdr);
  log();
  const both = scope === 'both' && !o.skills;
  const run = async (g: boolean, label: string, after?: () => unknown) => {
    if (both) log(`${B}${label}${R}`);
    const r = await updateScopeSkills(g, o);
    ((st.ok += r.successCount), (st.fail += r.failCount), (st.found += r.count));
    await after?.();
  };
  if (scope !== 'project') await run(true, 'Global Skills', () => both && log());
  const onP = async () => mode === 'check' && (st.modified = await reportModifiedProjectSkills(o));
  if (scope !== 'global') await run(false, 'Project Skills', onP);
  if (o.source && !st.found && !st.modified)
    logD('No installed skills found for the requested source.');
  else if (!o.source && o.skills && !st.found) {
    logD(`No installed skills found matching: ${o.skills.join(', ')}`);
    const s = o.skills.find((n) => n.includes('/'));
    if (s) log(`${D}To filter by source, run${R} ${T}npx skills ${mode} --source ${s}${R}`);
  }
  const failExit = (msg: string) => (log(msg), (process.exitCode = 1));
  log();
  if (st.ok > 0) logT(`✓ Updated ${st.ok} skill(s)`);
  if (st.fail > 0) failExit(`${D}Failed to update ${st.fail} skill(s)${R}`);
  const suf = o.source ? ' with the same filters' : '';
  const mOut = `${st.outdated} skill(s) can be updated; run ${B}npx skills update${R}${T}${suf} to install`;
  if (st.outdated > 0) failExit(`${T}${mOut}${R}`);
  const hint = o.source ? '' : `; run ${B}npx skills install --force${R}${T} to restore them`;
  if (st.modified > 0)
    failExit(`${T}${st.modified} skill(s) differ from skills-lock.json${hint}${R}`);
  const [sc, ok, fl] = [String(st.ok + st.fail), String(st.ok), String(st.fail)];
  track({ event: 'update', scope, skillCount: sc, successCount: ok, failCount: fl });
  log();
}

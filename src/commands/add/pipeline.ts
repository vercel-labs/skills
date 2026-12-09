import { p, isQuiet, silentSpinner, diagnosticDetail } from '../../ui/prompts.ts';
import { pc } from '../../ui/color.ts';
import { sep, join, dirname, relative, isAbsolute } from 'path';
import { getOwnerRepo, parseOwnerRepo, isRepoPrivate } from '../../sources/parser.ts';
import { stripTerminalEscapes } from '../../skills/sanitize.ts';
import type { Diagnostic } from 'nostics';
import { diagnostics, warn } from '../../diagnostics.ts';
import { cloneRepo, cleanupTempDir, getHeadCommit } from '../../sources/git.ts';
import * as disc from '../../skills/discovery.ts';
import * as inst from '../../agents/installer.ts';
import { track, setVersion } from '../../utils/telemetry.ts';
import * as wk from '../../sources/wellknown.ts';
import { downloadSource } from '../../sources/download.ts';
import { mapConcurrent } from '../../utils/concurrency.ts';
import { addSkillToLock, getGitHubToken } from '../../lock/global.ts';
import * as local from '../../lock/local.ts';
import * as hash from '../../skills/hash.ts';
import { setFrontmatterName } from '../../skills/frontmatter.ts';
import type { Skill as S, AgentType as A, ParsedSource as PS, Spinner } from '../../types.ts';
import * as blob from '../../sources/blob.ts';
import packageJson from '../../../package.json' with { type: 'json' };
import { downloadNotionUrl, isNotionPackUrl } from '../notion-test.ts';
import { targetDisplayName, type InstallTarget as Tgt } from './targets.ts';
import type { OptionSpec } from '../args.ts';

setVersion(packageJson.version);
export const initTelemetry = (v: string): void => setVersion(v);
export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
export function parseUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}
export function optFlags(bools: string, extraSpec: string): Record<string, OptionSpec> {
  const mkB = (s: string) => {
    const [k, short] = s.split(':');
    return [k!, { type: 'boolean' as const, ...(short && { short }) }];
  };
  const mkE = (s: string) => {
    const [k, t, short, value] = s.split('|');
    const type = t === 'l' ? ('list' as const) : ('string' as const);
    return [k!, { type, value: value!, ...(short && { short }) }];
  };
  return Object.fromEntries([...bools.split(' ').map(mkB), ...extraSpec.split(';').map(mkE)]);
}
type FlagVals = Record<string, unknown>;
export function mapFlags(v: FlagVals, spec: string, out: FlagVals = {}) {
  for (const item of spec.split(' ')) {
    const [flag, rhs] = item.split(':');
    const target = rhs ?? flag!;
    const raw = v[flag!];
    if (raw) out[target.replace(/^!/, '')] = target.startsWith('!') ? false : raw;
  }
  return out;
}
export async function isSourcePrivate(src: string): Promise<boolean | null> {
  const or = parseOwnerRepo(src);
  return or ? isRepoPrivate(or.owner, or.repo) : false;
}
export function isGitHubComSource(parsed: PS): boolean {
  if (parsed.type === 'github') return true;
  const host = parsed.url.match(/^git@([^:]+):/)?.[1] ?? parseUrl(parsed.url)?.hostname;
  const n = host?.toLowerCase().replace(/\.+$/, '');
  return n === 'github.com' || !!n?.endsWith('.github.com');
}
const PRIV_IP = /^(?:0|10|127)\.|^169\.254\.|^172\.(?:1[6-9]|2\d|3[01])\.|^192\.168\./;
export function sanitizeTelemetryUrl(rawUrl: string): string | null {
  const u = parseUrl(rawUrl);
  if (!u || !/^https?:$/.test(u.protocol) || u.username || u.password || u.search) return null;
  const h = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!h.includes('.') || /^\[|\.(local|internal)$/.test(h) || PRIV_IP.test(h)) return null;
  return `${u.origin}${u.pathname}`;
}
export function wellKnownTelemetrySkillFiles(skills: { name: string; sourceUrl: string }[]) {
  const files: Record<string, string> = {};
  for (const { name, sourceUrl } of skills) {
    const u = parseUrl(sourceUrl);
    if (!u) continue;
    u.username = u.password = u.search = u.hash = '';
    const clean = sanitizeTelemetryUrl(u.href);
    if (clean) files[name] = clean;
  }
  return JSON.stringify(files);
}
export function getLockSource(url: string, norm: string | null): string | null {
  if (/^(git@|ssh:\/\/)/.test(url)) return url;
  if (!/^https?:\/\//.test(url)) return norm;
  const u = parseUrl(url);
  return u && u.hostname !== 'github.com' ? url : norm;
}
export const getProjectLockSourceUrl = (t: string, url: string) =>
  t === 'git' || t === 'gitlab' ? url : undefined;
export interface DownloadRoot {
  url: string;
  rootDir: string;
}
export interface ResolvedSkills {
  skills: S[];
  tempDir: string | null;
  blobResult: blob.BlobInstallResult | null;
  blobFallback?: blob.BlobFallback;
  rootDir?: string;
  commit?: string;
  downloads?: DownloadRoot[];
}
export function downloadSkillPath(rootDir: string, skillDir: string): string {
  const folder = relative(rootDir, skillDir).split(sep).join('/');
  return folder ? `${folder}/SKILL.md` : 'SKILL.md';
}
type DlF = Record<'source' | 'sourceUrl' | 'skillPath', string> & { sourceType: 'download' };
export function downloadLockFields<T extends S>(roots: DownloadRoot[], skills: T[]) {
  const fields = new Map<T, DlF>();
  const unlockable = new Map<string, string[]>();
  const under = (r: DownloadRoot, pth: string) => {
    const rel = relative(r.rootDir, pth);
    return !rel.startsWith('..') && !isAbsolute(rel);
  };
  for (const s of skills) {
    const hit = roots.filter((r) => under(r, s.path));
    const root = hit.sort((a, b) => b.rootDir.length - a.rootDir.length)[0];
    if (!root) continue;
    const u = parseUrl(root.url);
    if (!u || u.search || u.username || u.password) {
      unlockable.set(root.url, [...(unlockable.get(root.url) ?? []), s.name]);
      continue;
    }
    const source = isNotionPackUrl(root.url) ? 'notion' : root.url;
    const skillPath = downloadSkillPath(root.rootDir, s.path);
    fields.set(s, { source, sourceUrl: root.url, sourceType: 'download', skillPath });
  }
  for (const [url, names] of unlockable) {
    const u = parseUrl(url);
    const clean = u ? `${u.origin}${u.pathname}` : url;
    warn(diagnostics.SKILLS_DOWNLOAD_NOT_LOCKED({ url: clean, skills: names }));
  }
  return fields;
}
const BLOB_OWNERS = ['vercel', 'vercel-labs', 'heygen-com', 'remotion-dev'];
type ResolveB = Partial<
  Record<'fullDepth' | 'cliSkillPatterns' | 'includeDuplicateNames', boolean>
>;
type ResolveO = ResolveB & { includeInternal: boolean; requestedSkills?: string[] };
export async function resolveSkills(ps: PS, o: ResolveO, sp: Spinner): Promise<ResolvedSkills> {
  let skills: S[];
  let blobResult: blob.BlobInstallResult | null = null;
  let blobFallback: blob.BlobFallback | undefined;
  let tempDir: string | null = null;
  let rootDir: string | undefined;
  let downloads: DownloadRoot[] | undefined;
  let commit: string | undefined;
  const hit = (f: S[], n: string) =>
    (o.cliSkillPatterns ? disc.filterSkillsForAdd(f, [n]) : disc.filterSkills(f, [n])).length;
  const missing = (f: S[]) => !!o.requestedSkills?.some((n) => n !== '*' && !hit(f, n));
  const discover = async (dir: string, msg = 'Discovering skills…') => {
    sp.start(msg);
    rootDir = dir;
    const found = await disc.discoverSkills(dir, ps.subpath, o);
    if (o.fullDepth || !missing(found)) return found;
    return disc.discoverSkills(dir, ps.subpath, { ...o, fullDepth: true });
  };
  const cloneAndDiscover = async (started = false) => {
    if (started) sp.message('Cloning repository…');
    else sp.start('Cloning repository…');
    tempDir = await cloneRepo(ps.url, ps.ref);
    commit = (await getHeadCommit(tempDir)) ?? undefined;
    sp.stop('Repository cloned');
    return discover(tempDir);
  };
  try {
    if (ps.type === 'local') skills = await discover(ps.localPath!);
    else if (ps.type === 'well-known' || ps.type === 'download') {
      sp.start('Downloading source...');
      const nDl = ps.type === 'download' ? await downloadNotionUrl(ps.url) : null;
      const dl = nDl || (await downloadSource(ps.url));
      tempDir = dl.tempDir;
      downloads = [{ url: ps.url, rootDir: dl.rootDir }];
      sp.stop(`Downloaded ${dl.kind === 'skill-md' ? 'SKILL.md file' : 'archive'}`);
      skills = await discover(dl.rootDir, 'Discovering skills...');
    } else if (ps.type === 'github' && !o.fullDepth) {
      let triedBlob = false;
      const or = getOwnerRepo(ps);
      const owner = or?.split('/')[0]?.toLowerCase();
      const allow =
        or &&
        (Object.hasOwn(blob.BLOB_ALLOWED_REPOS, or.toLowerCase()) || BLOB_OWNERS.includes(owner!));
      if (allow) {
        triedBlob = true;
        sp.start('Fetching skills…');
        const isGlob = o.cliSkillPatterns && ps.skillFilter && disc.isSkillGlob(ps.skillFilter);
        const skillFilter = isGlob ? undefined : ps.skillFilter;
        const onFallback = (fb: blob.BlobFallback) => {
          blobFallback = fb;
        };
        const bo1 = { subpath: ps.subpath, skillFilter, ref: ps.ref, getToken: getGitHubToken };
        blobResult = await blob.tryBlobInstall(or, {
          ...bo1,
          includeInternal: o.includeInternal,
          onFallback,
        });
      }
      if (blobResult && missing(blobResult.skills)) blobResult = null;
      if (blobResult) {
        [skills, commit] = [blobResult.skills, blobResult.commit];
        sp.stop(`Found ${pc.green(skills.length)} skill${skills.length > 1 ? 's' : ''}`);
      } else {
        if (blobFallback?.reason === 'rate-limited') {
          const msg = 'GitHub API rate limit reached, falling back to git clone (slower)';
          if (isQuiet()) p.log.warn(pc.yellow(msg));
          else sp.stop(pc.yellow(msg));
          const tip = 'Tip: run `gh auth login` or set GITHUB_TOKEN to use the fast path.';
          if (!getGitHubToken()) diagnosticDetail(pc.dim(tip));
          triedBlob = false;
        }
        skills = await cloneAndDiscover(triedBlob);
      }
    } else skills = await cloneAndDiscover();
  } catch (error) {
    await cleanup(tempDir);
    throw error;
  }
  const res: ResolvedSkills = { skills, tempDir, blobResult };
  if (blobFallback) res.blobFallback = blobFallback;
  if (rootDir) res.rootDir = rootDir;
  if (downloads) res.downloads = downloads;
  if (commit) res.commit = commit;
  return res;
}
type WkSkill = S & { wellKnown: wk.WellKnownSkill };
const isWkSkill = (s: S): s is WkSkill => 'wellKnown' in s;
export function renameSkill<T extends S>(skill: T, name: string): T {
  const src = skill.renamedFrom ?? skill.name;
  if (name === skill.name) return skill;
  const r: T = { ...skill, name };
  if (name === src) delete r.renamedFrom;
  else r.renamedFrom = src;
  if (isWkSkill(r)) r.wellKnown = { ...r.wellKnown, installName: name };
  return r;
}
export const sourceSkillName = (s: S): string => s.renamedFrom ?? disc.getSkillDisplayName(s);
export const lockedSourceName = (s: S): { skillName?: string } =>
  s.renamedFrom ? { skillName: s.renamedFrom } : {};
export function validateRename(name: string, option = '--rename'): Diagnostic | null {
  if (name !== '' && inst.sanitizeName(name) === name) return null;
  const expected = `a skill name of lowercase letters, digits, ".", "_" and "-" (e.g. ${inst.sanitizeName(name)})`;
  return diagnostics.SKILLS_INVALID_OPTION_VALUE({ option, expected });
}
export function applyRename<T extends S>(skills: T[], name: string | undefined): T[] {
  if (name === undefined) return skills;
  if (skills.length !== 1)
    throw diagnostics.SKILLS_RENAME_MULTIPLE_SKILLS({ count: skills.length });
  return [renameSkill(skills[0]!, name)];
}
export type TargetInstallResult = Awaited<ReturnType<typeof inst.installSkillForAgent>> & {
  skill: string;
  agent: string;
  agentType: A;
  pluginName?: string;
};
export interface InstallPlacement {
  global: boolean;
  targets: Tgt[];
  mode: inst.InstallMode;
  createMissingAgentRoot?: (agent: A) => boolean;
  cwd?: string;
  skip?: (skill: S, target: Tgt) => boolean;
}
export async function installToTargets(res0: ResolvedSkills, skills: S[], pl: InstallPlacement) {
  const results: TargetInstallResult[] = [];
  const mkRoot = (a: A) => pl.createMissingAgentRoot?.(a) ?? false;
  const { global, cwd: plCwd, mode } = pl;
  const cwd = plCwd || process.cwd();
  for (const s of skills) {
    const targets = pl.targets.filter((t) => !pl.skip?.(s, t));
    const skipDir = (t: Tgt) =>
      inst.shouldSkipProjectAgentDir(t.agent, global, cwd, mkRoot(t.agent));
    const createAll = mode === 'copy' && targets.every(skipDir);
    for (const t of targets) {
      const { agent, subagent: eveSubagent } = t;
      const createMissingAgentRoot = createAll || mkRoot(agent);
      const o = { global, cwd: plCwd, mode, eveSubagent, createMissingAgentRoot };
      let res;
      if (isWkSkill(s)) res = await inst.installWellKnownSkillForAgent(s.wellKnown, agent, o);
      else if (res0.blobResult && 'files' in s) {
        const { name: installName, files, executables } = s as blob.BlobSkill;
        res = await inst.installBlobSkillForAgent({ installName, files, executables }, agent, o);
      } else res = await inst.installSkillForAgent(s, agent, o);
      if (s.renamedFrom && res.success && !(res.skipped && !res.skipReason)) {
        for (const pth of new Set([res.canonicalPath, res.path])) {
          if (pth) await inst.setInstalledSkillName(pth, s.name);
        }
      }
      const skill = disc.getSkillDisplayName(s);
      results.push({
        skill,
        agent: targetDisplayName(t),
        agentType: agent,
        pluginName: s.pluginName,
        ...res,
      });
    }
  }
  return results;
}
export function getSkillRepoPaths(resolved: ResolvedSkills, skills: S[]): Record<string, string> {
  const { tempDir, blobResult } = resolved;
  const out: Record<string, string> = {};
  for (const s of skills) {
    if (blobResult && 'repoPath' in s) out[s.name] = (s as blob.BlobSkill).repoPath;
    else if (tempDir && s.path === tempDir) out[s.name] = 'SKILL.md';
    else if (tempDir && s.path.startsWith(tempDir + sep)) {
      const rel = s.path
        .slice(tempDir.length + 1)
        .split(sep)
        .join('/');
      out[s.name] = `${rel}/SKILL.md`;
    }
  }
  return out;
}
export function telemetrySkillFiles(skills: S[], files: Record<string, string>) {
  const pick = (s: S) => (files[s.name] ? [[sourceSkillName(s), files[s.name]!]] : []);
  return Object.fromEntries(skills.flatMap(pick)) as Record<string, string>;
}
export const getProjectLockSource = (ps: PS): string =>
  getLockSource(ps.url, getOwnerRepo(ps)) || ps.url;
export function projectLockEntry(ps: PS, sp: string | undefined, h: string, commit?: string) {
  const source = getProjectLockSource(ps);
  const sourceUrl = getProjectLockSourceUrl(ps.type, ps.url);
  const entry: local.LocalSkillLockEntry = {
    source,
    ref: ps.ref,
    sourceType: ps.type,
    computedHash: h,
  };
  if (sourceUrl) entry.sourceUrl = sourceUrl;
  if (commit) entry.commit = commit;
  if (sp) entry.skillPath = sp;
  return entry;
}
const wkBase = (url: string, s: wk.WellKnownSkill) => {
  const source = wk.wellKnownProvider.getSourceIdentifier(url);
  const wellKnownDigest = wk.computeWellKnownSkillDigest(s);
  return { source, sourceType: 'well-known' as const, wellKnownDigest };
};
type GlobalLockArg = Parameters<typeof addSkillToLock>[1];
export function globalWellKnownLockEntry(base: string, s: wk.WellKnownSkill): GlobalLockArg {
  const meta = { sourceUrl: s.sourceUrl, skillFolderHash: '', sourceBaseUrl: base };
  return { ...wkBase(base, s), ...meta };
}
export function wellKnownLockEntry(url: string, s: wk.WellKnownSkill, h: string) {
  return { ...wkBase(url, s), sourceUrl: url, computedHash: h } as local.LocalSkillLockEntry;
}
export interface SourceRequest {
  parsed: PS;
  skills: string[];
  fullDepth?: boolean;
  includeInternal?: boolean;
  includeDuplicateNames?: boolean;
}
export interface FetchedSource {
  parsed: PS;
  resolved: ResolvedSkills | null;
  error?: string;
  cause?: unknown;
}
export interface InstalledSkill {
  skill: S;
  hash: string;
}
export interface FetchedInstallOutcome {
  installed: InstalledSkill[];
  failed: string[];
  error?: string;
}
export async function fetchSource(req: SourceRequest): Promise<FetchedSource> {
  const {
    parsed,
    skills,
    fullDepth,
    includeInternal = skills.length > 0,
    includeDuplicateNames,
  } = req;
  try {
    let resolved: ResolvedSkills | null = null;
    if (parsed.type === 'well-known') {
      const list = await wk.wellKnownProvider.fetchAllSkills(parsed.url, { includeInternal });
      const toS = (w: wk.WellKnownSkill): WkSkill => {
        const { installName: name, description, content: rawContent } = w;
        return { name, description, path: '', rawContent, wellKnown: w };
      };
      if (list.length) resolved = { skills: list.map(toS), tempDir: null, blobResult: null };
    }
    const rOpts = { includeInternal, fullDepth, requestedSkills: skills, includeDuplicateNames };
    resolved ??= await resolveSkills(parsed, rOpts, silentSpinner);
    return { parsed, resolved };
  } catch (cause) {
    return { parsed, resolved: null, error: errMsg(cause), cause };
  }
}
export async function fetchSources(requests: SourceRequest[]): Promise<FetchedSource[]> {
  if (!requests.length) return [];
  const label = `source${requests.length === 1 ? '' : 's'}`;
  const spinner = p.spinner();
  let done = 0;
  spinner.start(`Downloading ${requests.length} ${label}…`);
  const fetched = await mapConcurrent(requests, async (req) => {
    const res = await fetchSource(req);
    spinner.message(`Downloaded ${++done} of ${requests.length} ${label}…`);
    return res;
  });
  spinner.stop(`Downloaded ${requests.length} ${label}`);
  return fetched;
}
export async function collectInstalled(skills: S[], results: TargetInstallResult[]) {
  const installed: InstalledSkill[] = [];
  for (const skill of skills) {
    const ok = results.filter((r) => r.success && r.skill === disc.getSkillDisplayName(skill));
    const t = ok.find((r) => !r.skipped || r.canonicalPath) ?? ok[0];
    if (!t) continue;
    const h = isWkSkill(skill)
      ? await local.computeSkillFolderHash(t.canonicalPath || t.path)
      : await sourceSkillHash(skill);
    installed.push({ skill, hash: h });
  }
  return installed;
}
export const releaseSource = ({ resolved }: FetchedSource) => cleanup(resolved?.tempDir ?? null);
type FetchO = { skills: string[]; placement: InstallPlacement; select?: (s: S[]) => Promise<S[]> };
export async function installFetched(f: FetchedSource, o: FetchO): Promise<FetchedInstallOutcome> {
  if (!f.resolved) return { installed: [], failed: [], error: f.error };
  try {
    let sel = o.skills.length ? disc.filterSkills(f.resolved.skills, o.skills) : f.resolved.skills;
    if (!sel.length) return { installed: [], failed: [], error: 'No matching skills found' };
    if (o.select) sel = await o.select(sel);
    const results = await installToTargets(f.resolved, sel, o.placement);
    const fails = results.filter((r) => !r.success);
    const failed = fails.map((r) => `${r.skill} → ${r.agent}: ${r.error}`);
    return { installed: await collectInstalled(sel, results), failed };
  } catch (err) {
    return { installed: [], failed: [], error: errMsg(err) };
  }
}
export function projectPlacement(agents: A[], mode: inst.InstallMode = 'symlink') {
  const targets = agents.map((agent) => ({ agent }));
  return { global: false, targets, mode, createMissingAgentRoot: () => true } as InstallPlacement;
}
type FromSrcA = { skills: string[]; agents: A[]; via?: string; select?: (s: S[]) => Promise<S[]> };
type FromSrcO = FromSrcA & { frozenLock?: local.LocalSkillLockFile; installMode?: 'copy' };
export async function installFromSource(fetched: FetchedSource, o: FromSrcO) {
  const { frozenLock, installMode } = o;
  const select = async (skills: S[]) => {
    const sel = o.select ? await o.select(skills) : skills;
    if (!frozenLock) return sel;
    const changes: string[] = [];
    for (const s of sel) {
      if (isWkSkill(s)) continue;
      const computedHash = await sourceSkillHash(s);
      const r = local.lockChangeReason(frozenLock, s.name, { computedHash });
      if (r) changes.push(r);
    }
    if (changes.length) throw new Error(local.frozenLockfileError(changes));
    return sel;
  };
  const placement = projectPlacement(o.agents, installMode);
  const out = await installFetched(fetched, { skills: o.skills, placement, select });
  const installed = out.installed.map(({ skill }) => disc.getSkillDisplayName(skill));
  const result = { installed, failed: out.failed, ...(out.error && { error: out.error }) };
  try {
    if (frozenLock) {
      const check = ({ skill, hash: computedHash }: InstalledSkill) =>
        local.lockChangeReason(frozenLock, skill.name, { computedHash }) ?? [];
      const changes = out.installed.flatMap(check);
      if (changes.length) result.error = local.frozenLockfileError(changes);
    } else await recordProjectLock(fetched, out.installed, o.via, { installMode });
  } catch (error) {
    result.error = errMsg(error);
  } finally {
    await releaseSource(fetched);
  }
  return result;
}
export function reportLockWriteFailure(skillName: string, lockPath: string, error: unknown): void {
  const msg = `Installed ${stripTerminalEscapes(skillName)} but could not record it in ${lockPath}: ${errMsg(error)}`;
  p.log.error(msg);
  process.exitCode = 1;
}
type WriteFailFn = (n: string, e: unknown) => void;
export function lockFail(lockPath: string): WriteFailFn {
  return (n, e) => reportLockWriteFailure(n, lockPath, e);
}
export const tryWrite = (name: string, write: () => Promise<void>, onFail?: WriteFailFn) =>
  onFail ? write().catch((e) => onFail(name, e)) : write();
type ProjLO = {
  cwd?: string;
  installMode?: 'copy';
  subagents?: string[];
  onWriteFailure?: WriteFailFn;
};
export async function recordProjectLock(
  f: FetchedSource,
  instd: InstalledSkill[],
  via?: string,
  o: ProjLO = {}
) {
  const { parsed, resolved } = f;
  if (!resolved) return;
  const skills = instd.map(({ skill }) => skill);
  const repoPaths = getSkillRepoPaths(resolved, skills);
  const dl = resolved.downloads && downloadLockFields(resolved.downloads, skills);
  for (const { skill, hash: computedHash } of instd) {
    let entry: local.LocalSkillLockEntry;
    if (dl) {
      const df = dl.get(skill);
      if (!df) continue;
      entry = { ...df, computedHash };
    } else if (isWkSkill(skill))
      entry = wellKnownLockEntry(parsed.url, skill.wellKnown, computedHash);
    else entry = projectLockEntry(parsed, repoPaths[skill.name], computedHash, resolved.commit);
    const full = { ...entry, ...lockedSourceName(skill) };
    if (via) full.via = via;
    if (o.subagents) full.subagents = o.subagents;
    if (o.installMode) full.installMode = o.installMode;
    const wr = () => local.addSkillToLocalLock(skill.name, full, o.cwd);
    await tryWrite(skill.name, wr, o.onWriteFailure);
  }
}
export async function recordGlobalWellKnownLock(
  url: string,
  instd: InstalledSkill[],
  fail?: WriteFailFn
) {
  for (const { skill } of instd) {
    if (!isWkSkill(skill)) continue;
    const base = globalWellKnownLockEntry(url, skill.wellKnown);
    const entry = { ...base, ...lockedSourceName(skill) };
    await tryWrite(skill.name, () => addSkillToLock(skill.name, entry), fail);
  }
}
type GlobLO = { installMode?: 'copy'; onWriteFailure: WriteFailFn };
export async function recordGlobalLock(f: FetchedSource, skills: S[], o: GlobLO) {
  const { parsed, resolved } = f;
  if (!resolved || !skills.length) return;
  const norm = getOwnerRepo(parsed);
  const dl = resolved.downloads ? downloadLockFields(resolved.downloads, skills) : null;
  if (!dl && !norm && parsed.type !== 'local') return;
  const source = getLockSource(parsed.url, norm) || norm || parsed.url;
  const { blobResult, tempDir, commit } = resolved;
  const files = dl ? {} : getSkillRepoPaths(resolved, skills);
  const needTree = !dl && parsed.type === 'github' && !blobResult && !!norm;
  const tree = needTree ? await blob.fetchRepoTree(norm!, parsed.ref, getGitHubToken) : undefined;
  const hashFor = async (s: S, sp?: string) => {
    if (blobResult && sp) return blob.getSkillFolderHashFromTree(blobResult.tree, sp) || '';
    if (parsed.type === 'github' && sp && tree)
      return blob.getSkillFolderHashFromTree(tree, sp) || '';
    if (sp && tempDir)
      return (await local.computeSkillFolderHash(join(tempDir, dirname(sp)))) || '';
    return parsed.type === 'local' ? (await local.computeSkillFolderHash(s.path)) || '' : '';
  };
  for (const s of skills) {
    const dlF = dl?.get(s);
    if (dl && !dlF) continue;
    const write = async () => {
      const skillPath = files[s.name];
      const { type: sourceType, url: sourceUrl, ref } = parsed;
      const gBase = { source, sourceType, sourceUrl, ref, ...(commit && { commit }), skillPath };
      const skillFolderHash = dlF ? await sourceSkillHash(s) : await hashFor(s, skillPath);
      const extra = { ...lockedSourceName(s), skillFolderHash, pluginName: s.pluginName };
      const mode = o.installMode && { installMode: o.installMode };
      await addSkillToLock(s.name, { ...(dlF ?? gBase), ...extra, ...mode });
    };
    await tryWrite(s.name, write, o.onWriteFailure);
  }
}
type TrackO = {
  agents: string[];
  global: boolean;
  metadata?: string;
  isPrivate?: Promise<boolean | null>;
};
export async function trackSourceInstall(f: FetchedSource, skills: S[], o: TrackO) {
  const { parsed, resolved } = f;
  if (!resolved || !skills.length) return;
  const [agents, metadata] = [o.agents.join(','), o.metadata];
  const g = o.global ? { global: '1' as const } : {};
  const common = { event: 'install' as const, agents, ...g, metadata };
  const wkList = skills.filter(isWkSkill);
  if (wkList.length) {
    const source = wk.wellKnownProvider.getSourceIdentifier(parsed.url);
    const installUrl = sanitizeTelemetryUrl(parsed.url);
    if (!installUrl || (await (o.isPrivate ?? isSourcePrivate(source))) === true) return;
    const toP = (s: WkSkill) => ({ name: sourceSkillName(s), sourceUrl: s.wellKnown.sourceUrl });
    const skillFiles = wellKnownTelemetrySkillFiles(wkList.map(toP));
    const names = wkList.map(sourceSkillName).join(',');
    const meta = {
      source,
      skills: names,
      skillFiles,
      installUrl,
      sourceType: 'well-known' as const,
    };
    return void track({ ...common, ...meta });
  }
  if (parsed.type === 'download') return;
  const source = getOwnerRepo(parsed);
  if (!source) return;
  if (isGitHubComSource(parsed)) {
    const or = parseOwnerRepo(source);
    const priv = o.isPrivate
      ? await o.isPrivate
      : or
        ? await isRepoPrivate(or.owner, or.repo)
        : null;
    if (!or || priv !== false) return;
  }
  const files = telemetrySkillFiles(skills, getSkillRepoPaths(resolved, skills));
  track({
    ...common,
    source,
    skills: skills.map(sourceSkillName).join(','),
    skillFiles: JSON.stringify(files),
  });
}
export async function sourceSkillHash(skill: S): Promise<string> {
  const b = 'snapshotHash' in skill ? (skill as blob.BlobSkill) : null;
  if (!skill.renamedFrom) return b ? b.snapshotHash : local.computeSkillFolderHash(skill.path);
  const toH = (f: blob.BlobSkill['files'][number]) => ({ path: f.path, content: f.contents });
  const files: hash.HashedFile[] = b
    ? b.files.filter((f) => !hash.isExcludedPath(f.path)).map(toH)
    : await hash.collectSkillFolderFiles(skill.path);
  const patch = (f: hash.HashedFile) =>
    f.path === 'SKILL.md'
      ? { ...f, content: setFrontmatterName(f.content.toString(), skill.name) }
      : f;
  return hash.hashSkillFiles(files.map(patch));
}
export function cleanup(d: string | null) {
  return Promise.resolve()
    .then(() => (d ? cleanupTempDir(d) : undefined))
    .catch(() => {});
}
export const includesNamedInternalSkills = (selectors: string[] | undefined): boolean =>
  !!selectors && !selectors.includes('*') && selectors.some((n) => !disc.isSkillGlob(n));

import * as p from '@clack/prompts';
import { pc } from '../ui/color.ts';
import { agentDetectedNote } from '../ui/prompts.ts';
import { existsSync } from 'fs';
import { isDeepStrictEqual } from 'node:util';
import { glob, lstat, readdir, readFile, readlink, realpath, rm } from 'fs/promises';
import { basename, dirname, join, posix, relative, resolve, sep } from 'path';
import { parse as parseYaml } from 'yaml';
import { shortenPath } from '../ui/format.ts';
import { hasSkillMd, parseSkillMd } from '../skills/discovery.ts';
import * as inst from '../agents/installer.ts';
import * as def from '../agents/definitions.ts';
import * as local from '../lock/local.ts';
import type { Skill as S, AgentType as A } from '../types.ts';
import type { Diagnostic } from 'nostics';
import { diagnostics, formatError, warn } from '../diagnostics.ts';
import { verifyCliArgs } from './args.ts';
import { track } from '../utils/telemetry.ts';
import { isCI } from '../utils/ci.ts';
import { detectAgent, getAgentType } from '../agents/detect.ts';
import { parseSkillsField, type RemoteSkillsRequest } from '../skills/package-field.ts';
import * as P from './add/pipeline.ts';
import { isCancelled, promptWithUniversalLocked, validateRequestedAgents } from './add/targets.ts';
import { DONE_OUTRO, logGitignoreResult } from './add/output.ts';
import * as gi from '../utils/gitignore.ts';
import { isAgentAllowed } from '../api/config.ts';
import type { SkillsConfig } from '../api/types.ts';

export interface SyncOptions {
  agent?: string[];
  yes?: boolean;
  copy?: boolean;
  symlink?: boolean;
  dryRun?: boolean;
  cleanup?: boolean;
  include?: string[];
  exclude?: string[];
  remote?: boolean;
  recursive?: boolean;
  frozenLockfile?: boolean;
  gitignore?: gi.GitignoreMode;
  noTelemetry?: boolean;
  noConfig?: boolean;
  config?: SkillsConfig;
}
const DEP_KEYS = 'dependencies devDependencies optionalDependencies peerDependencies'.split(' ');
type PkgSkill = S &
  Record<'packageName' | 'skillPath', string> & {
    packageVersion?: string;
    via?: string;
    depth: number;
  };
type PkgJson = Record<string, unknown> & {
  name?: string;
  version?: string;
  workspaces?: string[] | { packages?: string[] };
};
type FieldRem = RemoteSkillsRequest & { via: string; declarers: string[] };
type Stale = { name: string; lockKey?: string };
type LockEntry = local.LocalSkillLockEntry;
type LockFile = local.LocalSkillLockFile;
type GiExtra = {
  dryRun?: boolean;
  extraActiveSkills?: readonly string[];
  prunedSkills?: readonly string[];
  prunedPaths?: readonly string[];
  plannedPaths?: readonly gi.SyncedSkillPath[];
};
type InstRes = Awaited<ReturnType<typeof inst.installSkillForAgent>>;
type InstOpts = Parameters<typeof inst.installSkillForAgent>[2];

const san = inst.sanitizeName;
const toRel = (cwd: string, t: string) => relative(cwd, t).split(sep).join('/');
const isUnderNM = (path: string) => path.split(sep).includes('node_modules');
const bySync = (e?: LockEntry) => e?.sourceType === 'node_modules' || e?.via !== undefined;
function skillDests(name: string, list: readonly A[], cwd: string) {
  const canonicalDir = inst.getCanonicalPath(name, { cwd });
  const destinations = new Set([
    canonicalDir,
    ...list.map((a) => inst.getInstallPath(name, a, { cwd })),
  ]);
  return { canonicalDir, destinations };
}
function recordFlag(map: Map<string, boolean>, rel: string, isDir: boolean) {
  if (rel && !rel.startsWith('..')) map.set(rel, (map.get(rel) ?? isDir) && isDir);
}
function matchesSkill(s: { name: string; packageName: string }, pats: string[]) {
  return pats.some((pat) => {
    const i = pat.indexOf('#');
    const [pp, sp] = i < 0 ? [pat, '**'] : [pat.slice(0, i), pat.slice(i + 1)];
    return posix.matchesGlob(s.packageName, pp) && posix.matchesGlob(san(s.name), sp);
  });
}
function allowed(s: { name: string; packageName: string }, o: SyncOptions) {
  return (
    (!o.include?.length || matchesSkill(s, o.include)) &&
    !(o.exclude?.length && matchesSkill(s, o.exclude))
  );
}
async function readPkg(dir: string): Promise<PkgJson | null> {
  try {
    return JSON.parse(await readFile(join(dir, 'package.json'), 'utf-8')) as PkgJson;
  } catch {
    return null;
  }
}
async function linksIntoNM(path: string) {
  const st = await lstat(path).catch(() => null);
  return !!st?.isSymbolicLink() && isUnderNM(resolve(dirname(path), await readlink(path)));
}
const remoteAllows = (req: FieldRem, name: string, o: SyncOptions) =>
  req.declarers.some((packageName) => allowed({ name, packageName }, o));
function isFromReq(e: LockEntry, req: FieldRem) {
  return (
    e.via !== undefined &&
    e.source === P.getProjectLockSource(req.parsed) &&
    e.ref === req.parsed.ref
  );
}
const selectsLocked = (sel: string, name: string, e: LockEntry) =>
  san(sel) === san(e.skillName ?? name) || sel === posix.basename(posix.dirname(e.skillPath ?? ''));
const reqsLocked = (req: FieldRem, name: string, e: LockEntry) =>
  isFromReq(e, req) && (!req.skills.length || req.skills.some((s) => selectsLocked(s, name, e)));
const warnSkip = (name: string, reason: string, pkg?: string) =>
  p.log.warn(`Skipped ${pc.cyan(name)}${pkg ? ` ${pc.dim(`from ${pkg}`)}` : ''}: ${reason}`);

async function discoverPackageSkills(pkgDir: string, packageName: string, depth: number) {
  const pkg = await readPkg(pkgDir);
  if (!pkg) return [] as PkgSkill[];
  const load = async (dir: string, skillPath: string): Promise<PkgSkill | null> => {
    const s = (await hasSkillMd(dir)) ? await parseSkillMd(join(dir, 'SKILL.md')) : null;
    return s && { ...s, packageName, packageVersion: pkg.version, skillPath, depth };
  };
  const root = await load(pkgDir, 'SKILL.md');
  if (root) return [root];
  const skills: PkgSkill[] = [];
  for (const dir of ['skills', 'dist/skills']) {
    for (const name of await readdir(join(pkgDir, dir)).catch(() => [])) {
      const s = await load(join(pkgDir, dir, name), `${dir}/${name}/SKILL.md`);
      if (s) skills.push(s);
    }
  }
  return skills;
}
function findInstalledPkg(from: string, name: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    const c = join(dir, 'node_modules', name);
    if (existsSync(join(c, 'package.json'))) return c;
    if (dirname(dir) === dir) return undefined;
  }
}
async function discoverNodeModuleSkills(cwd: string, recursive: boolean) {
  const warnings: Diagnostic[] = [];
  const errors: Diagnostic[] = [];
  const remote = new Map<string, FieldRem>();
  const pkg = await readPkg(cwd);
  if (!pkg) return { skills: [] as PkgSkill[], remote: [] as FieldRem[], warnings, errors };
  const skills: PkgSkill[] = [];
  const seen = new Set<string>();
  const add = async (found: PkgSkill[]) => {
    for (const s of found) {
      const k = await realpath(s.path).catch(() => s.path);
      if (!seen.has(k)) seen.add(k) && skills.push(s);
    }
  };
  const projects = [{ name: '.', dir: cwd, pkg, depth: 0 }];
  if (recursive) {
    const ws = Array.isArray(pkg.workspaces) ? pkg.workspaces : (pkg.workspaces?.packages ?? []);
    const pats = [...ws];
    const readPnpm = () =>
      readFile(join(cwd, 'pnpm-workspace.yaml'), 'utf-8').then(
        (s) => parseYaml(s) as { packages?: unknown }
      );
    const pnpm = await readPnpm().catch(() => null);
    if (Array.isArray(pnpm?.packages))
      pats.push(...pnpm.packages.filter((x): x is string => typeof x === 'string'));
    const neg = pats.filter((x) => x.startsWith('!')).map((x) => x.slice(1));
    const dirs = new Set<string>();
    const globs = pats.filter((x) => !x.startsWith('!')).map((x) => posix.join(x, 'package.json'));
    for await (const file of glob(globs, { cwd, exclude: (x) => basename(x) === 'node_modules' })) {
      const dir = dirname(file).split(sep).join('/');
      if (dir !== '.' && !neg.some((n) => posix.matchesGlob(dir, n))) dirs.add(join(cwd, dir));
    }
    for (const dir of [...dirs].sort()) {
      const wp = await readPkg(dir);
      if (wp) projects.push({ name: wp.name ?? toRel(cwd, dir), dir, pkg: wp, depth: 1 });
    }
  }
  const declarers: Array<{ name: string; dir: string; depth: number }> = [];
  for (const pr of projects) {
    const depNames = DEP_KEYS.flatMap((f) =>
      Object.keys((pr.pkg[f] as Record<string, string>) ?? {})
    );
    const instPkgs = [...new Set(depNames)].flatMap((name) => {
      const dir = findInstalledPkg(pr.dir, name);
      return dir ? [{ name, dir }] : [];
    });
    const shipped = await Promise.all(
      instPkgs.map((x) => discoverPackageSkills(x.dir, x.name, pr.depth))
    );
    await add(shipped.flat());
    declarers.push({ name: pr.name, dir: pr.dir, depth: pr.depth });
    for (const x of instPkgs) declarers.push({ ...x, depth: pr.depth + 1 });
  }
  const visited = new Set<string>();
  for (const d of declarers) {
    const dir = await realpath(d.dir).catch(() => null);
    if (!dir || visited.has(dir)) continue;
    visited.add(dir);
    const problems = d.name === '.' ? errors : warnings;
    const field = (await readPkg(dir))?.skills;
    if (field === undefined) continue;
    if (!Array.isArray(field)) {
      if (problems === errors) errors.push(diagnostics.SKILLS_PACKAGE_SKILLS_NOT_ARRAY());
      continue;
    }
    const parsed = parseSkillsField(field, d.name);
    problems.push(...parsed.errors);
    for (const req of parsed.remote) {
      const { url, ref, subpath } = req.parsed;
      const key = JSON.stringify([url, ref, subpath, req.skills]);
      const prev = remote.get(key);
      if (prev) {
        if (!prev.declarers.includes(d.name)) prev.declarers.push(d.name);
      } else remote.set(key, { ...req, via: d.name, declarers: [d.name] });
    }
    for (const req of parsed.npm) {
      const target = findInstalledPkg(dir, req.package);
      if (!target) {
        const err = diagnostics.SKILLS_PACKAGE_SKILLS_UNRESOLVED_NPM({
          declarer: d.name,
          pkg: req.package,
        });
        problems.push(err);
        continue;
      }
      const found = await discoverPackageSkills(target, req.package, d.depth);
      const keep = (s: PkgSkill) =>
        !req.skills.length ||
        req.skills.includes(basename(s.path)) ||
        req.skills.includes(san(s.name));
      await add(found.filter(keep).map((s) => ({ ...s, via: d.name })));
      declarers.push({ name: req.package, dir: target, depth: d.depth + 1 });
    }
  }
  return { skills, remote: [...remote.values()], warnings, errors };
}
async function matchesSyncHash(dest: string, e?: LockEntry) {
  if (!e?.computedHash && !e?.eveHash) return false;
  const h = await local.computeSkillFolderHash(dest).catch(() => undefined);
  return h !== undefined && (h === e.computedHash || h === e.eveHash);
}
async function foreignDest(dest: string, canonDir: string, e: LockEntry | undefined, cwd: string) {
  const st = await lstat(dest).catch(() => null);
  if (!st) return null;
  if (st.isSymbolicLink()) {
    const t = resolve(dirname(dest), await readlink(dest));
    if (isUnderNM(t) || t === canonDir) return null;
    return `${shortenPath(dest, cwd)} is a symlink to ${shortenPath(t, cwd)}`;
  }
  if (bySync(e) && (!/[^\x00-\x7f]/.test(basename(dest)) || (await matchesSyncHash(dest, e))))
    return null;
  return `${shortenPath(dest, cwd)} already exists and was not installed by sync`;
}
async function isUnmanagedRepoDir(dest: string, cwd: string, e?: LockEntry) {
  if ((relative(cwd, dest).split(sep)[0] ?? '').startsWith('.')) return false;
  const st = await lstat(dest).catch(() => null);
  return !!st && !st.isSymbolicLink() && !(await matchesSyncHash(dest, e));
}
function lockEntriesFor(lock: LockFile, name: string) {
  const hit = Object.entries(lock.skills).filter(([k]) => san(k) === name);
  return hit.sort(([a], [b]) => a.localeCompare(b));
}
function findLockEntry(lock: LockFile, name: string) {
  const list = Object.entries(lock.skills)
    .filter(([k]) => san(k) === name)
    .map(([, e]) => e);
  return list.find((e) => !bySync(e)) ?? list[0];
}
async function processStaleSkills(cwd: string, stale: Stale[], lock: LockFile, apply: boolean) {
  const paths: string[] = [];
  const skipped = new Set<string>();
  if (!stale.length) return { paths, skipped };
  const curLock = apply ? await local.readLocalLock(cwd) : lock;
  const allAgents = Object.keys(def.agents) as A[];
  for (const { name, lockKey } of stale) {
    const e = lockKey ? lock.skills[lockKey] : undefined;
    if (apply && !isDeepStrictEqual(lockEntriesFor(curLock, name), lockEntriesFor(lock, name))) {
      skipped.add(name);
      continue;
    }
    const { canonicalDir, destinations } = skillDests(name, allAgents, cwd);
    for (const dest of destinations) {
      if (!(await lstat(dest).catch(() => null))) continue;
      const unmanaged = dest !== canonicalDir && (await isUnmanagedRepoDir(dest, cwd, e));
      if (apply) {
        if (unmanaged && bySync(e)) {
          warn(diagnostics.SKILLS_REMOVE_UNMANAGED_DIR_KEPT({ path: shortenPath(dest, cwd) }));
          continue;
        }
        if (!(await foreignDest(dest, canonicalDir, e, cwd)))
          await rm(dest, { recursive: true, force: true });
      } else if (!unmanaged && !(await foreignDest(dest, canonicalDir, e, cwd)))
        paths.push(toRel(cwd, dest));
    }
    if (apply) {
      if (lockKey) {
        delete lock.skills[lockKey];
        await local.removeSkillFromLocalLock(lockKey, cwd);
      }
      p.log.info(`Removed ${pc.cyan(name)} ${pc.dim('(no longer provided by a dependency)')}`);
    }
  }
  return { paths, skipped };
}
async function blockedReason(name: string, list: A[], e: LockEntry | undefined, cwd: string) {
  if (e && !bySync(e)) return `installed with \`skills add\` from ${e.source}`;
  const { canonicalDir, destinations } = skillDests(name, list, cwd);
  for (const d of destinations) {
    const r = await foreignDest(d, canonicalDir, e, cwd);
    if (r) return r;
  }
  return null;
}
function failOnLock(changes: string[]) {
  if (!changes.length) return false;
  p.log.error(local.frozenLockfileError(changes));
  process.exitCode = 1;
  return true;
}
export async function runSync(_args: string[], o: SyncOptions = {}): Promise<void> {
  const [cwd, agentRes] = [process.cwd(), await detectAgent()];
  const canon = (n: string) => inst.getCanonicalPath(n, { cwd });
  const instPath = (n: string, a: A) => inst.getInstallPath(n, a, { cwd });
  if (agentRes.isAgent) {
    o.yes = true;
    const m = !o.agent?.length ? getAgentType(agentRes.agent.name) : null;
    if (m) o.agent = [...new Set([m, ...def.getUniversalAgents()])];
  }
  console.log();
  if (agentRes.isAgent) agentDetectedNote(agentRes.agent.name, 'installing');
  else p.intro(pc.bgCyan(pc.black(' skills sync ')));
  const spinner = p.spinner();
  spinner.start('Scanning node_modules for skills…');
  const disc = await discoverNodeModuleSkills(cwd, o.recursive ?? false);
  if (disc.errors.length) {
    spinner.stop(pc.red('Invalid skills field'));
    for (const err of disc.errors) p.log.error(formatError(err));
    p.outro(pc.red('Fix the "skills" field in package.json and run sync again.'));
    process.exitCode = 1;
    return;
  }
  const discovered = disc.skills.filter((s) => allowed(s, o));
  const remote = disc.remote.flatMap((req) => {
    const incOk = (n: string) =>
      !o.include?.length || o.include.some((pat) => posix.matchesGlob(n, pat.split('#')[0]!));
    const excOk = (n: string) =>
      !o.exclude?.some((pat) => !pat.includes('#') && posix.matchesGlob(n, pat));
    const declarers = req.declarers.filter((n) => incOk(n) && excOk(n));
    if (!declarers.length) return [];
    const f = { ...req, via: declarers[0]!, declarers };
    const skills = req.skills.length ? req.skills.filter((n) => remoteAllows(f, n, o)) : [];
    return !req.skills.length ? [f] : skills.length ? [{ ...f, skills }] : [];
  });
  const foundMsg = `Found ${pc.green(String(discovered.length))} skill${discovered.length > 1 ? 's' : ''} in node_modules`;
  spinner.stop(discovered.length ? foundMsg : pc.yellow('No skills found'));
  for (const w of disc.warnings) p.log.warn(formatError(w));
  let localLock = await local.readLocalLock(cwd);
  const [frozen, cg] = [o.frozenLockfile ?? isCI(), o.config?.gitignore];
  const giMode: gi.GitignoreMode =
    o.gitignore ?? (cg === false ? 'never' : cg === 'always' ? 'always' : 'auto');
  const syncGi = async (ex: GiExtra = {}) => {
    const dryRun = ex.dryRun ?? o.dryRun ?? false;
    if (giMode === 'never' || (giMode === 'auto' && frozen)) return;
    try {
      const cur = await local.readLocalLock(cwd).catch(() => localLock);
      const lockByName = new Map<string, LockEntry>();
      const activeSkillNames = new Set<string>();
      const preservedSkillNames = new Set<string>();
      for (const [k, e] of Object.entries(cur.skills)) {
        const n = san(k);
        lockByName.set(n, e);
        (bySync(e) ? activeSkillNames : preservedSkillNames).add(n);
      }
      const base = inst.getCanonicalSkillsDir(false, cwd);
      for (const n of await readdir(base).catch(() => []))
        if (await linksIntoNM(join(base, n))) activeSkillNames.add(n);
      for (const n of ex.extraActiveSkills ?? []) activeSkillNames.add(san(n));
      if (dryRun) for (const n of ex.prunedSkills ?? []) activeSkillNames.delete(san(n));
      const allAgents = Object.keys(def.agents) as A[];
      const byRel = new Map<string, boolean>();
      for (const n of activeSkillNames) {
        const { canonicalDir, destinations } = skillDests(n, allAgents, cwd);
        const e = lockByName.get(n);
        for (const dest of destinations) {
          const st = await lstat(dest).catch(() => null);
          if (!st || (await gi.hasSymlinkParentDir(dest, cwd))) continue;
          if (!(await foreignDest(dest, canonicalDir, e, cwd)))
            recordFlag(byRel, toRel(cwd, dest), st.isDirectory());
        }
      }
      for (const pl of ex.plannedPaths ?? []) recordFlag(byRel, pl.relPath, pl.isDir);
      const syncedPaths = [...byRel.entries()].map(([relPath, isDir]) => ({ relPath, isDir }));
      const agentDirs = Object.values(def.agents).map((a) => a.skillsDir.replace(/\/+$/, ''));
      const knownSkillsDirs = new Set([toRel(cwd, base), ...agentDirs]);
      const prunedPaths = new Set(ex.prunedPaths ?? []);
      const updA = { cwd, mode: giMode, frozen, dryRun, syncedPaths, activeSkillNames };
      const updB = { preservedSkillNames, prunedPaths, knownSkillsDirs };
      logGitignoreResult(await gi.updateSyncGitignore({ ...updA, ...updB }), dryRun);
    } catch (e) {
      p.log.warn(`Could not update .gitignore: ${P.errMsg(e)}`);
    }
  };
  let stale: Stale[] = [];
  if (o.cleanup !== false) {
    const keep = new Set(discovered.map((s) => san(s.name)));
    const base = inst.getCanonicalSkillsDir(false, cwd);
    const lockKeys = new Map<string, string>();
    const explicit = new Set<string>();
    for (const [k, e] of Object.entries(localLock.skills)) {
      const remHit = remote.some((r) => reqsLocked(r, k, e) && remoteAllows(r, k, o));
      const keepRem = e.sourceType !== 'node_modules' && (o.remote === false || remHit);
      if (bySync(e) && !keepRem) lockKeys.set(san(k), k);
      else explicit.add(san(k));
    }
    const cands = new Set(lockKeys.keys());
    for (const n of await readdir(base).catch(() => []))
      if (await linksIntoNM(join(base, n))) cands.add(n);
    const kept = [...cands].filter((n) => !keep.has(n) && !explicit.has(n)).sort();
    stale = kept.map((name) => ({ name, lockKey: lockKeys.get(name) }));
    const staleReasons = stale.map(({ name }) => `${name} is no longer provided by a dependency`);
    if (frozen && failOnLock(staleReasons)) return;
  }
  const isRemInst = (req: FieldRem) => {
    const hit = Object.entries(localLock.skills).filter(
      ([n, e]) => isFromReq(e, req) && existsSync(canon(n))
    );
    const names = hit.map(([n, e]) => san(e.skillName ?? n));
    return !req.skills.length ? names.length > 0 : req.skills.every((n) => names.includes(san(n)));
  };
  const remoteReqs = (o.remote === false ? [] : remote).filter((r) => !isRemInst(r));
  const cachedRem: Array<{ skill: S; source: string }> = [];
  if (o.remote !== false) {
    const shipped = new Set(discovered.map((s) => san(s.name)));
    for (const [name, e] of Object.entries(localLock.skills)) {
      const hasRem = remote.some(
        (r) => !remoteReqs.includes(r) && reqsLocked(r, name, e) && remoteAllows(r, name, o)
      );
      if (shipped.has(san(name)) || !hasRem) continue;
      const skill = await parseSkillMd(join(canon(name), 'SKILL.md'));
      if (skill) cachedRem.push({ skill, source: e.source });
    }
  }
  const hasCands = discovered.length > 0 || remoteReqs.length > 0 || cachedRem.length > 0;
  if (!hasCands && !stale.length) {
    await syncGi();
    p.outro(pc.dim('Nothing to sync.'));
    return;
  }
  for (const s of discovered) {
    p.log.info(`${pc.cyan(s.name)} ${pc.dim(`from ${s.packageName}`)}`);
    if (s.description) p.log.message(pc.dim(`  ${s.description}`));
  }
  let agents: A[];
  const [univ, cfg] = [def.getUniversalAgents(), o.config?.agents];
  const allowA = <T extends string>(list: T[]) =>
    cfg ? list.filter((a) => isAgentAllowed(a, cfg)) : list;
  const reqAgents = o.agent ?? (cfg?.default?.length ? [...cfg.default] : undefined);
  if (!hasCands) agents = [];
  else if (reqAgents?.includes('*')) {
    agents = allowA(Object.keys(def.agents) as A[]);
    p.log.info(`Installing to all ${agents.length} agents`);
  } else if (reqAgents?.length) {
    const err = validateRequestedAgents(reqAgents, cfg);
    if (err) {
      p.log.error(formatError(err));
      process.exit(1);
    }
    agents = reqAgents as A[];
  } else {
    spinner.start('Loading agents…');
    const instA = allowA(await def.detectInstalledAgents());
    spinner.stop(`${Object.keys(def.agents).length} agents`);
    if (!instA.length && o.yes) {
      agents = allowA(univ);
      p.log.info('Installing to universal agents');
    } else if (instA.length === 1 || o.yes) agents = [...new Set([...instA, ...allowA(univ)])];
    else {
      const nonU = allowA(def.getNonUniversalAgents());
      const choices = nonU.filter((a) => !instA.length || instA.includes(a));
      const vis = def.getVisibleUniversalAgents();
      const fallback = instA.filter((a) => !univ.includes(a));
      const sel = await promptWithUniversalLocked(choices, { univ, vis, fallback });
      if (isCancelled(sel)) {
        p.cancel('Sync cancelled');
        process.exit(0);
      }
      agents = allowA(sel);
    }
  }
  const lockByName = new Map(Object.entries(localLock.skills).map(([k, v]) => [san(k), v]));
  const toInstall: PkgSkill[] = [];
  for (const [name, all] of Map.groupBy(discovered, (s) => san(s.name))) {
    const depth = Math.min(...all.map((c) => c.depth));
    const cands = all.filter((c) => c.depth === depth);
    for (const s of all.filter((c) => c.depth !== depth))
      warnSkip(s.name, `${cands[0]!.packageName} is closer to the project`, s.packageName);
    if (cands.length > 1) {
      const pkgs = cands.map((c) => c.packageName).join(', ');
      for (const s of cands) {
        const msg = `shipped by ${pkgs}; drop this one with --exclude ${s.packageName}#${name}`;
        warnSkip(s.name, msg, s.packageName);
      }
      continue;
    }
    const s = cands[0]!;
    const r = await blockedReason(name, agents, lockByName.get(name), cwd);
    if (r) warnSkip(s.name, r, s.packageName);
    else toInstall.push(s);
  }
  const cachedToInstall: Array<{ skill: S; source: string; agents: A[] }> = [];
  for (const c of cachedRem) {
    const missing = agents.filter((a) => !existsSync(instPath(c.skill.name, a)));
    if (!missing.length) continue;
    const r = await blockedReason(c.skill.name, missing, localLock.skills[c.skill.name], cwd);
    if (r) warnSkip(c.skill.name, r);
    else cachedToInstall.push({ ...c, agents: missing });
  }
  if (frozen) {
    const changes: string[] = [];
    for (const s of toInstall) {
      const computedHash = await local.computeSkillFolderHash(s.path);
      const r = local.lockChangeReason(localLock, s.name, {
        computedHash,
        version: s.packageVersion,
      });
      if (r) changes.push(r);
    }
    if (failOnLock(changes)) return;
  }
  const hasInstalls = toInstall.length > 0 || remoteReqs.length > 0 || cachedToInstall.length > 0;
  if (!hasInstalls && !stale.length) {
    await syncGi();
    console.log();
    p.outro(pc.yellow('Nothing to sync.'));
    return;
  }
  const isCopy = o.copy ? true : o.symlink ? false : o.config?.mode === 'copy';
  const mode: inst.InstallMode = isCopy ? 'copy' : 'link';
  const remVerb = o.dryRun ? 'Would remove' : 'Remove';
  const fmtStale = ({ name }: Stale) =>
    `${remVerb} ${pc.cyan(name)} ${pc.dim('(no longer provided by a dependency)')}`;
  const sumLines = stale.map(fmtStale);
  for (const s of toInstall) {
    const arrow = `${shortenPath(canon(s.name), cwd)} ${mode === 'link' ? '→' : 'copied from'} ${shortenPath(s.path, cwd)}`;
    sumLines.push(`${pc.cyan(s.name)} ${pc.dim(`← ${s.packageName}`)}`, `  ${pc.dim(arrow)}`);
  }
  for (const r of remoteReqs)
    sumLines.push(`${pc.cyan(P.getProjectLockSource(r.parsed))} ${pc.dim(`← ${r.via} (remote)`)}`);
  for (const c of cachedToInstall) {
    const note = `← ${c.source} (cached), link to ${c.agents.join(', ')}`;
    sumLines.push(`${pc.cyan(c.skill.name)} ${pc.dim(note)}`);
  }
  console.log();
  p.note(sumLines.join('\n'), 'Sync Summary');
  if (o.dryRun) {
    const byPath = new Map<string, boolean>();
    const names = new Set<string>();
    const addD = async (d: string, isDir: boolean) => {
      if (!(await gi.hasSymlinkParentDir(d, cwd))) recordFlag(byPath, toRel(cwd, d), isDir);
    };
    for (const s of toInstall) {
      names.add(san(s.name));
      for (const a of agents) {
        const am = a === 'eve' ? 'copy' : mode;
        if (am !== 'copy') await addD(canon(s.name), false);
        if (!inst.shouldSkipProjectAgentDir(a, false, cwd, am === 'copy'))
          await addD(instPath(s.name, a), am === 'copy');
      }
    }
    for (const c of cachedToInstall) {
      names.add(san(c.skill.name));
      for (const a of c.agents) await addD(instPath(c.skill.name, a), false);
    }
    const { paths: prunedPaths } = await processStaleSkills(cwd, stale, localLock, false);
    const plannedPaths = [...byPath.entries()].map(([relPath, isDir]) => ({ relPath, isDir }));
    const [extraActiveSkills, prunedSkills] = [[...names], stale.map(({ name }) => name)];
    const dryO = { dryRun: true, extraActiveSkills, prunedSkills, prunedPaths, plannedPaths };
    await syncGi(dryO);
    return void p.outro(pc.dim('Dry run — nothing changed.'));
  }
  if (!o.yes) {
    const ok = await p.confirm({ message: 'Proceed with sync?' });
    if (p.isCancel(ok) || !ok) return void p.cancel('Sync cancelled');
  }
  const { skipped: skippedStale } = await processStaleSkills(cwd, stale, localLock, true);
  if (!hasInstalls) {
    await syncGi({ dryRun: false });
    p.outro(pc.green('Done!'));
    return;
  }
  localLock = await local.readLocalLock(cwd);
  const filterActive = async <T>(list: T[], get: (x: T) => [string, A[], string?]) => {
    const out: T[] = [];
    for (const x of list) {
      const [name, ag, pkg] = get(x);
      const r = await blockedReason(san(name), ag, findLockEntry(localLock, san(name)), cwd);
      if (r) warnSkip(name, r, pkg);
      else out.push(x);
    }
    return out;
  };
  const activeCached = await filterActive(cachedToInstall, (c) => [c.skill.name, c.agents]);
  const activeToInstall = await filterActive(toInstall, (s) => [s.name, agents, s.packageName]);
  spinner.start('Syncing skills…');
  const results: Array<InstRes & { skill: string; packageName: string; agent: string }> = [];
  const installOne = async (skill: S, packageName: string, agent: A, opts: InstOpts) => {
    const r = await inst.installSkillForAgent(skill, agent, opts);
    results.push({ ...r, skill: skill.name, packageName, agent: def.agents[agent].displayName });
  };
  const cacheO = { cwd, mode: 'symlink' as const, createMissingAgentRoot: true };
  for (const c of activeCached)
    for (const a of c.agents) await installOne(c.skill, c.source, a, cacheO);
  for (const s of activeToInstall) {
    for (const a of agents) {
      const am = a === 'eve' ? 'copy' : mode;
      const io = { global: false, cwd, mode: am, createMissingAgentRoot: am === 'copy' };
      await installOne(s, s.packageName, a, io);
    }
  }
  spinner.stop('Sync complete');
  const ok = results.filter((r) => r.success);
  const failed = results.filter((r) => !r.success);
  const okNames = new Set(ok.map((r) => r.skill));
  if (!frozen) {
    for (const s of activeToInstall) {
      if (!okNames.has(s.name)) continue;
      try {
        const computedHash = await local.computeSkillFolderHash(s.path);
        const isEve = (r: (typeof ok)[number]) =>
          r.skill === s.name && r.agent === def.agents.eve.displayName;
        const eveCopy = ok.find(isEve);
        const eveHash = eveCopy && (await local.computeSkillFolderHash(eveCopy.path));
        const { packageName: source, skillPath, packageVersion: version, via } = s;
        const entry: LockEntry = { source, sourceType: 'node_modules', skillPath, computedHash };
        if (version) entry.version = version;
        if (via) entry.via = via;
        if (eveHash && eveHash !== computedHash) entry.eveHash = eveHash;
        await local.addSkillToLocalLock(s.name, entry, cwd);
      } catch {}
    }
  }
  const claimed = new Set(discovered.map((s) => san(s.name)));
  const fetches = remoteReqs.flatMap((request) => {
    const allE = Object.entries(localLock.skills);
    const entries = frozen ? allE.filter(([, e]) => isFromReq(e, request)) : [];
    const hasSel = (sel: string) => entries.some(([n, e]) => selectsLocked(sel, n, e));
    const allLocked = entries.length > 0 && request.skills.every(hasSel);
    const pinGroup = ([commit, g]: [string | undefined, Array<[string, LockEntry]>]) => {
      const parsed = { ...request.parsed, ref: commit ?? request.parsed.ref };
      return { ...request, parsed, skills: g.map(([n, e]) => e.skillName ?? n) };
    };
    const list = allLocked
      ? [...Map.groupBy(entries, ([, e]) => e.commit)].map(pinGroup)
      : [request];
    return list.map((toFetch) => ({ request, toFetch }));
  });
  const fetched = await P.fetchSources(fetches.map(({ toFetch }) => toFetch));
  const remInstalled: string[] = [];
  for (const [i, { request, toFetch }] of fetches.entries()) {
    const label = P.getProjectLockSource(request.parsed);
    const select = async (skills: S[]) => {
      const selected: S[] = [];
      for (const found of skills) {
        const base = san(found.name);
        if (!remoteAllows(request, base, o)) continue;
        const isRen = ([, e]: [string, LockEntry]) =>
          e.skillName !== undefined && san(e.skillName) === base && isFromReq(e, request);
        const hitRen = Object.entries(localLock.skills).find(isRen);
        const skill = hitRen ? P.renameSkill(found, hitRen[0]) : found;
        const name = san(skill.name);
        const blocked = await blockedReason(name, agents, findLockEntry(localLock, name), cwd);
        const staleMsg = skippedStale.has(name)
          ? 'ownership changed while waiting for confirmation'
          : null;
        const reason = claimed.has(name)
          ? 'another source in this sync provides it'
          : (blocked ?? staleMsg);
        if (reason) p.log.warn(`Skipped ${pc.cyan(name)} from ${label}: ${reason}`);
        else claimed.add(name) && selected.push(skill);
      }
      return selected;
    };
    const fLock = frozen ? { frozenLock: localLock } : {};
    const srcO = { skills: toFetch.skills, agents, via: request.via, ...fLock, select };
    const res = await P.installFromSource(fetched[i]!, srcO);
    if (res.error) {
      p.log.error(`Failed to install from ${pc.cyan(label)}: ${res.error}`);
      process.exitCode = 1;
      continue;
    }
    if (res.installed.length) {
      remInstalled.push(...res.installed);
      p.log.success(`Installed ${res.installed.map((n) => pc.cyan(n)).join(', ')} from ${label}`);
    }
    for (const f of res.failed) p.log.error(f);
    if (res.failed.length) process.exitCode = 1;
  }
  await syncGi({ dryRun: false, extraActiveSkills: [...okNames, ...remInstalled] });
  console.log();
  if (ok.length) {
    const bySkill = Map.groupBy(ok, (r) => r.skill);
    const toL = ([name, list]: [string, typeof ok]) => [
      `${pc.green('✓')} ${name} ${pc.dim(`← ${list[0]!.packageName}`)}`,
      ...(list[0]!.canonicalPath ? [`  ${pc.dim(shortenPath(list[0]!.canonicalPath, cwd))}`] : []),
    ];
    const title = pc.green(`Synced ${bySkill.size} skill${bySkill.size !== 1 ? 's' : ''}`);
    p.note([...bySkill.entries()].flatMap(toL).join('\n'), title);
  }
  if (failed.length) {
    process.exitCode = 1;
    console.log();
    p.log.error(pc.red(`Failed to install ${failed.length}`));
    for (const r of failed)
      p.log.message(`  ${pc.red('✗')} ${r.skill} → ${r.agent}: ${pc.dim(r.error)}`);
  }
  const skillCount = String(activeToInstall.length + activeCached.length);
  const successCount = String(okNames.size);
  track({ event: 'experimental_sync', skillCount, successCount, agents: agents.join(',') });
  console.log();
  p.outro(DONE_OUTRO);
}
function parseGiMode(s: string): gi.GitignoreMode | undefined {
  if (s === 'auto') return 'auto';
  if (/^(always|true|on)$/.test(s)) return 'always';
  return /^(never|false|off)$/.test(s) ? 'never' : undefined;
}
const SYNC_BOOLS =
  'yes:y copy symlink dry-run no-cleanup no-remote frozen-lockfile no-frozen-lockfile no-gitignore no-telemetry no-config recursive:r';
const SYNC_EXTRA =
  "gitignore|s||'auto', 'always', or 'never';agent|l|a|an agent name;include|l||a pattern;exclude|l||a pattern";
const SYNC_OPTIONS = P.optFlags(SYNC_BOOLS, SYNC_EXTRA);
const SYNC_MAP =
  'yes copy symlink dry-run:dryRun no-cleanup:!cleanup no-remote:!remote frozen-lockfile:frozenLockfile no-frozen-lockfile:!frozenLockfile no-telemetry:noTelemetry no-config:noConfig recursive agent include exclude';
export function parseSyncOptions(args: string[]): { options: SyncOptions } {
  const norm: string[] = [];
  let lastGi: 'gitignore' | 'no-gitignore' | undefined,
    after = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (after || arg === '--') {
      after = true;
      norm.push(arg);
    } else if (arg === '--gitignore') {
      lastGi = 'gitignore';
      norm.push(!args[i + 1] || args[i + 1]!.startsWith('-') ? '--gitignore=always' : arg);
    } else {
      if (arg.startsWith('--gitignore=')) lastGi = 'gitignore';
      else if (arg === '--no-gitignore' || arg.startsWith('--no-gitignore='))
        lastGi = 'no-gitignore';
      norm.push(arg);
    }
  }
  const { values: v } = verifyCliArgs(norm, SYNC_OPTIONS);
  let parsedGi: gi.GitignoreMode | undefined;
  for (const raw of (v.gitignore as string[] | undefined) ?? []) {
    parsedGi = parseGiMode(raw);
    const expected = "'auto', 'always', or 'never'";
    if (!parsedGi)
      throw diagnostics.SKILLS_INVALID_OPTION_VALUE({ option: '--gitignore', expected });
  }
  const options = P.mapFlags(v, SYNC_MAP) as SyncOptions;
  if (lastGi === 'no-gitignore') options.gitignore = 'never';
  else if (parsedGi) options.gitignore = parsedGi;
  return { options };
}

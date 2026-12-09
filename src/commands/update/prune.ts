import { lstatSync, readFileSync, readdirSync } from 'fs';
import { lstat, realpath } from 'fs/promises';
import { dirname, isAbsolute, join, sep } from 'path';
import { agents, getEveSubagents } from '../../agents/definitions.ts';
import * as git from '../../sources/git.ts';
import * as inst from '../../agents/installer.ts';
import * as lLock from '../../lock/local.ts';
import { sanitizeName as sn } from '../../skills/sanitize.ts';
import { isExcluded } from '../../skills/hash.ts';
import type { AgentType } from '../../types.ts';
import { buildLocalCloneSource } from './source.ts';
type F1 = 'source' | 'sourceUrl' | 'sourceType' | 'ref';
type F2 = 'skillPath' | 'skillName' | 'computedHash' | 'commit';
export type PruneLockEntry = Partial<Pick<lLock.LocalSkillLockEntry, F1 | F2>>;
type PLock = Record<string, PruneLockEntry>;
const FIELDS = 'source sourceUrl sourceType ref skillPath skillName computedHash commit'.split(
  ' '
) as (F1 | F2)[];
const within = (r: string, p: string) => p === r || p.startsWith(r + sep);
const mode = (s: { mode: number }) => s.mode & 0o7777;
const tryStat = (p: string) =>
  lstat(p).catch((e) => ((e as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined));
const real = (p: string) => realpath(p).catch(() => null);
const rd = (p: string) => readdirSync(p, { withFileTypes: true });
function matchesCopy(ref: string, d: string): boolean {
  if (mode(lstatSync(ref)) !== mode(lstatSync(d))) return false;
  const src = rd(ref).filter((e) => !isExcluded(e.name, e.isDirectory()));
  const dst = rd(d);
  if (src.length !== dst.length) return false;
  const names = new Set(dst.map((e) => e.name));
  return src.every((e) => {
    if (!names.has(e.name)) return false;
    const [sp, ip] = [join(ref, e.name), join(d, e.name)];
    const [ss, is] = [lstatSync(sp), lstatSync(ip)];
    if (ss.isDirectory() && is.isDirectory()) return matchesCopy(sp, ip);
    const sameM = ss.isFile() && is.isFile() && mode(ss) === mode(is);
    return sameM && readFileSync(sp).equals(readFileSync(ip));
  });
}
async function upstreamMissing(co: string, sp: string) {
  const parts = sp.split(/[\\/]/).filter(Boolean);
  if (isAbsolute(sp) || parts.some((p) => p === '.' || p === '..')) return false;
  let cur = co;
  for (const part of parts) {
    const st = await tryStat((cur = join(cur, part)));
    if (st === undefined || st?.isSymbolicLink()) return false;
    if (st === null) return git.isGitPathMissing(co, parts.join('/'));
  }
  return false;
}
export async function pruneSkipReason(name: string, g: boolean, locks?: PLock, co?: string) {
  if (g) return 'the global lock does not contain a portable installed-content hash';
  if (!co) return 'this source has no Git checkout to verify';
  if (name === '*') return 'the installed name is reserved by the remove command';
  const e = locks?.[name];
  if (!e?.computedHash) return 'no trusted installed-content hash is available';
  const t = e.sourceType;
  if (t === 'local' || t === 'node_modules') return 'the skill comes from a local source';
  const { source, skillPath: sp, commit: c } = e;
  if (!(source && sp && c && git.isCommitSha(c)))
    return 'the original source, path, or commit is unavailable';
  if (e.skillName && e.skillName !== name) return 'the installed skill was renamed';
  const cs = buildLocalCloneSource({ ...e, source });
  if (!cs || !(await upstreamMissing(co, sp)))
    return 'the current source path cannot be verified as deleted';
  const orig = await git.cloneRepo(cs, c).catch(() => null);
  if (!orig) return 'the original installed commit cannot be retrieved';
  try {
    const hd = (await git.getHeadCommit(orig))?.toLowerCase();
    if (hd !== c.toLowerCase()) return 'the original installed commit cannot be verified';
    const ref = join(orig, dirname(sp));
    const okR =
      within(await realpath(orig), await realpath(ref)) && (await lstat(ref)).isDirectory();
    const sameH = okR && (await lLock.computeSkillFolderHash(ref)) === e.computedHash;
    if (!sameH) return 'the original installed contents cannot be verified';
    const cwd = await realpath(process.cwd());
    const all = (await lLock.readLocalLock(cwd)).skills;
    const [cur, dir] = [all[name], sn(name)];
    if (!cur || FIELDS.some((f) => cur[f] !== e[f])) return 'the lock entry changed during update';
    if (Object.keys(all).some((k) => k !== name && sn(k) === dir))
      return 'another lock entry uses the same install name';
    const [gOpt, cn] = [{ global: true, cwd }, inst.getCanonicalPath(name, { cwd })];
    const [paths, gPaths] = [new Set([cn]), new Set([inst.getCanonicalPath(name, gOpt)])];
    const eveDir = (s: string) => join(inst.getEveSubagentSkillsDir(s, cwd), dir);
    for (const id of Object.keys(agents) as AgentType[]) {
      const a = agents[id];
      paths.add(inst.getInstallPath(name, id, { cwd })).add(join(cwd, a.skillsDir, dir));
      const gd = a.globalSkillsDir;
      if (gd) gPaths.add(inst.getInstallPath(name, id, gOpt)).add(join(gd, dir));
      if (id === 'eve') getEveSubagents(cwd).forEach((s) => paths.add(eveDir(s)));
    }
    const inspect = async (p: string) => {
      const st = await tryStat(p);
      return st ? { st, res: join(await realpath(dirname(p)), dir), tgt: await real(p) } : st;
    };
    const [gRes, gTgt] = [new Set<string>(), new Set<string>()];
    for (const gp of gPaths) {
      const x = await inspect(gp);
      if (x === undefined) return 'a global install path cannot be inspected';
      if (!x) continue;
      if (!x.tgt) return 'a global install path cannot be resolved';
      (gRes.add(x.res), gTgt.add(x.tgt));
    }
    for (const p of paths) {
      const x = await inspect(p);
      if (x === undefined) return 'an install path cannot be inspected';
      if (!x) continue;
      const sh = gRes.has(x.res) || (!!x.tgt && gTgt.has(x.tgt));
      if (sh) return 'an install path is shared with global skills';
      if (!within(cwd, x.res)) return 'an install path resolves outside the project';
      if (x.st.isSymbolicLink()) {
        if (p === cn) return 'the canonical skill is a symlink';
        if (!x.tgt || x.tgt !== (await real(cn)))
          return 'an agent link does not point to the canonical skill';
      } else if (!x.st.isDirectory()) return 'an install path is not a directory';
      else if (!matchesCopy(ref, p)) return 'it has local changes or cannot be verified';
    }
    return null;
  } catch {
    return 'the installed or original contents cannot be inspected';
  } finally {
    await git.cleanupTempDir(orig);
  }
}

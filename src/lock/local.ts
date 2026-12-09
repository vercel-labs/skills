import { createHash } from 'crypto';
import { existsSync } from 'fs';
import { readdir, readFile } from 'fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'path';
import { isDeepStrictEqual } from 'util';
import { diagnostics } from '../diagnostics.ts';
import { computeSkillFolderHash } from '../skills/hash.ts';
import { sanitizeName } from '../skills/sanitize.ts';
import { AGENTS_DIR, SKILLS_SUBDIR } from '../utils/constants.ts';
import { readLockFile, withFileLock, writeLockFile } from './file.ts';

export { computeSkillFolderHash };
type K<S extends string> = S extends `${infer A} ${infer B}` ? A | K<B> : S;
const VER = 2;
export type LocalSkillLockEntry = Record<K<'source sourceType computedHash'>, string> &
  Partial<
    Record<
      K<'sourceUrl ref commit skillPath skillName version via eveHash wellKnownDigest'>,
      string
    >
  > & { subagents?: string[]; installMode?: 'copy' };
export type LocalSkillLockFile = { version: number; skills: Record<string, LocalSkillLockEntry> };

export const getLocalLockPath = (cwd?: string): string =>
  join(cwd || process.cwd(), 'skills-lock.json');
export const getInstalledSkillDir = (name: string, cwd?: string): string =>
  join(cwd || process.cwd(), AGENTS_DIR, SKILLS_SUBDIR, sanitizeName(name));
const readRaw = (path: string) =>
  readLockFile<LocalSkillLockFile>(path, {
    empty: () => ({ version: VER, skills: {} }),
    invalid: diagnostics.SKILLS_INVALID_LOCAL_LOCK,
  });
const withLock = <T>(cwd: string | undefined, fn: (dir: string, path: string) => Promise<T>) => {
  const dir = cwd || process.cwd();
  const path = getLocalLockPath(dir);
  return withFileLock(path, diagnostics.SKILLS_LOCAL_LOCK_BUSY, () => fn(dir, path));
};
export async function readLocalLockForPinning(cwd?: string): Promise<LocalSkillLockFile> {
  const path = getLocalLockPath(cwd);
  const lock = await readRaw(path);
  if (lock.version !== VER)
    throw diagnostics.SKILLS_INVALID_LOCAL_LOCK({
      path,
      reason: `expected version ${VER} to record commits, found version ${lock.version}`,
    });
  return lock;
}
export async function readLocalLock(
  cwd?: string,
  { persistMigration = false }: { persistMigration?: boolean } = {}
): Promise<LocalSkillLockFile> {
  const dir = cwd || process.cwd();
  const path = getLocalLockPath(dir);
  const parsed = await readRaw(path);
  if (parsed.version !== VER && parsed.version !== 1)
    throw diagnostics.SKILLS_INVALID_LOCAL_LOCK({
      path,
      reason: `unsupported lock version ${parsed.version} (expected ${VER})`,
    });
  for (const e of Object.values(parsed.skills))
    if (e.sourceType === 'local' && !isAbsolute(e.source)) e.source = resolve(dir, e.source);
  if (parsed.version === 1) {
    await Promise.all(
      Object.entries(parsed.skills).map(async ([name, e]) => {
        const d = getInstalledSkillDir(name, dir);
        e.computedHash =
          e.computedHash && existsSync(join(d, 'SKILL.md'))
            ? await computeLegacySkillFolderHash(d)
                .then((h) => (h === e.computedHash ? computeSkillFolderHash(d) : ''))
                .catch(() => '')
            : '';
      })
    );
    parsed.version = VER;
    if (persistMigration) await writeLocalLock(parsed, dir);
  }
  return parsed;
}
export async function computeLegacySkillFolderHash(skillDir: string): Promise<string> {
  const files: Array<{ p: string; c: Buffer }> = [];
  const collect = async (dir: string): Promise<void> => {
    await Promise.all(
      (await readdir(dir, { withFileTypes: true })).map(async (e) => {
        const full = join(dir, e.name);
        if (e.isDirectory() && e.name !== '.git' && e.name !== 'node_modules') await collect(full);
        else if (e.isFile())
          files.push({
            p: relative(skillDir, full).split('\\').join('/'),
            c: await readFile(full),
          });
      })
    );
  };
  await collect(skillDir);
  const hash = createHash('sha256');
  for (const f of files.sort((a, b) => a.p.localeCompare(b.p))) hash.update(f.p).update(f.c);
  return hash.digest('hex');
}
export async function getLockedSkillState(
  name: string,
  entry: Pick<LocalSkillLockEntry, 'computedHash'>,
  cwd?: string,
  dir = getInstalledSkillDir(name, cwd)
): Promise<'tracked' | 'missing' | 'modified'> {
  if (!existsSync(join(dir, 'SKILL.md'))) return 'missing';
  return !entry.computedHash
    ? 'modified'
    : (await computeSkillFolderHash(dir).catch(() => null)) === entry.computedHash
      ? 'tracked'
      : 'modified';
}
const portableLocal = (src: string, dir: string) => {
  const abs = isAbsolute(src) ? src : resolve(dir, src);
  const rel = relative(dir, abs);
  if (isAbsolute(rel)) return abs.split(sep).join('/');
  const p = rel.split(sep).join('/');
  return !p ? '.' : p === '..' || p.startsWith('../') ? p : `./${p}`;
};
const writeUnlocked = (lock: LocalSkillLockFile, dir: string, path: string) =>
  writeLockFile(path, {
    version: lock.version,
    skills: Object.fromEntries(
      Object.entries(lock.skills).map(([k, e]): [string, LocalSkillLockEntry] => [
        k,
        e.sourceType === 'local' ? { ...e, source: portableLocal(e.source, dir) } : e,
      ])
    ),
  });
const updateLocal = <T>(cwd: string | undefined, change: (lock: LocalSkillLockFile) => T) =>
  withLock(cwd, async (dir, path) => {
    const lock = await readLocalLock(dir);
    const res = change(lock);
    if (res !== false) await writeUnlocked(lock, dir, path);
    return res;
  });
export const writeLocalLock = (lock: LocalSkillLockFile, cwd?: string): Promise<void> =>
  withLock(cwd, (dir, path) => writeUnlocked(lock, dir, path));
export const addSkillToLocalLock = (
  name: string,
  entry: LocalSkillLockEntry,
  cwd?: string
): Promise<void> => updateLocal(cwd, (l) => void (l.skills = { ...l.skills, [name]: entry }));
export const removeSkillFromLocalLock = (name: string, cwd?: string): Promise<boolean> =>
  updateLocal(cwd, (l) => (Object.hasOwn(l.skills, name) ? (delete l.skills[name], true) : false));
export async function pinLocalSkillCommits(
  pins: readonly { name: string; entry: LocalSkillLockEntry; commit: string }[],
  cwd?: string
): Promise<number> {
  if (!pins.length) return 0;
  return withLock(cwd, async (_dir, path) => {
    const lock = await readLocalLockForPinning(cwd);
    let n = 0;
    for (const { name, entry, commit } of pins) {
      const cur = lock.skills[name];
      if (cur && !cur.commit && isDeepStrictEqual(cur, entry))
        ((lock.skills[name] = { ...cur, commit }), n++);
    }
    if (n) await writeLockFile(path, lock);
    return n;
  });
}
export function lockChangeReason(
  lock: LocalSkillLockFile,
  name: string,
  entry: Pick<LocalSkillLockEntry, 'computedHash' | 'version'>
): string | null {
  const locked = lock.skills[name];
  if (!locked) return `${name} is not in skills-lock.json`;
  if (!locked.computedHash)
    return `${name} has no content hash in skills-lock.json (migrated from version 1, and the installed skill was missing or did not match)`;
  if (locked.computedHash !== entry.computedHash)
    return `${name} has changed since skills-lock.json was written`;
  return locked.version !== entry.version
    ? `${name} comes from version ${entry.version ?? 'unknown'}, skills-lock.json has ${locked.version ?? 'unknown'}`
    : null;
}
export const frozenLockfileError = (changes: string[]): string =>
  [
    'Cannot install with --frozen-lockfile because skills-lock.json is not up to date:',
    ...changes.map((c) => `  ${c}`),
    'Run again with --no-frozen-lockfile to update it.',
  ].join('\n');

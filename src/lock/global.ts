import { mkdir } from 'fs/promises';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { diagnostics, warn } from '../diagnostics.ts';
import { readLockFile, withFileLock, writeLockFile } from './file.ts';

type K<S extends string> = S extends `${infer A} ${infer B}` ? A | K<B> : S;
const LOCK_FILE = '.skill-lock.json';
const VER = 3;
export type SkillLockEntry = Record<
  K<'source sourceType sourceUrl skillFolderHash installedAt updatedAt'>,
  string
> &
  Partial<
    Record<K<'ref commit skillPath skillName pluginName sourceBaseUrl wellKnownDigest'>, string>
  > & { installMode?: 'copy' };
export type DismissedPrompts = { findSkillsPrompt?: boolean };
export type SkillLockFile = {
  version: number;
  skills: Record<string, SkillLockEntry>;
  dismissed?: DismissedPrompts;
  lastSelectedAgents?: string[];
};

export const getSkillLockPath = (): string =>
  process.env.XDG_STATE_HOME
    ? join(process.env.XDG_STATE_HOME, 'skills', LOCK_FILE)
    : join(homedir(), '.agents', LOCK_FILE);
export async function readSkillLock(): Promise<SkillLockFile> {
  const lock = await readLockFile<SkillLockFile>(getSkillLockPath(), {
    empty: () => ({ version: VER, skills: {}, dismissed: {} }),
    invalid: diagnostics.SKILLS_INVALID_GLOBAL_LOCK,
  });
  if (lock.version >= VER) return lock;
  for (const e of Object.values(lock.skills)) {
    if (typeof e.skillFolderHash !== 'string') e.skillFolderHash = '';
    delete (e as SkillLockEntry & { contentHash?: string }).contentHash;
  }
  return { ...lock, version: VER };
}
async function updateLock<T>(change: (lock: SkillLockFile) => T): Promise<T> {
  const p = getSkillLockPath();
  await mkdir(dirname(p), { recursive: true });
  return withFileLock(p, diagnostics.SKILLS_GLOBAL_LOCK_BUSY, async () => {
    const lock = await readSkillLock();
    const res = change(lock);
    await writeLockFile(p, lock);
    return res;
  });
}
async function updatePrefs(change: (lock: SkillLockFile) => void): Promise<void> {
  try {
    await updateLock(change);
  } catch (err) {
    if (!diagnostics.SKILLS_INVALID_GLOBAL_LOCK.is(err)) throw err;
    warn(err);
  }
}
export const getGitHubToken = (): string | null =>
  process.env.GITHUB_TOKEN || process.env.GH_TOKEN || null;
export async function fetchSkillFolderHash(
  ownerRepo: string,
  skillPath: string,
  getToken?: (() => string | null) | null,
  ref?: string
): Promise<string | null> {
  const { fetchRepoTree, getSkillFolderHashFromTree } = await import('../sources/blob.ts');
  const tree = await fetchRepoTree(ownerRepo, ref, getToken ?? undefined);
  return tree ? getSkillFolderHashFromTree(tree, skillPath) : null;
}
export const addSkillToLock = (
  name: string,
  entry: Omit<SkillLockEntry, 'installedAt' | 'updatedAt'>
): Promise<void> =>
  updateLock((lock) => {
    const now = new Date().toISOString();
    lock.skills[name] = {
      ...entry,
      installedAt: lock.skills[name]?.installedAt ?? now,
      updatedAt: now,
    };
  });
export const removeSkillFromLock = (name: string): Promise<boolean> =>
  updateLock((lock) =>
    Object.hasOwn(lock.skills, name) ? (delete lock.skills[name], true) : false
  );
export const getSkillFromLock = async (name: string): Promise<SkillLockEntry | null> =>
  (await readSkillLock()).skills[name] ?? null;
export const isPromptDismissed = async (key: keyof DismissedPrompts): Promise<boolean> =>
  (await readSkillLock()).dismissed?.[key] === true;
export const dismissPrompt = (key: keyof DismissedPrompts): Promise<void> =>
  updatePrefs((l) => void (l.dismissed = { ...l.dismissed, [key]: true }));
export const getLastSelectedAgents = async (): Promise<string[] | undefined> =>
  (await readSkillLock()).lastSelectedAgents;
export const saveSelectedAgents = (agents: string[]): Promise<void> =>
  updatePrefs((l) => void (l.lastSelectedAgents = agents));

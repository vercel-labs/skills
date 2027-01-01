import { mkdir } from 'fs/promises';
import { homedir } from 'os';
import { dirname, join } from 'path';
import type { Scope } from '../api/types.ts';
import { diagnostics, warn } from '../diagnostics.ts';
import { readLockFile, withFileLock, writeLockFile } from './file.ts';

const AGENTS_DIR = '.agents';
const LOCK_FILE = '.skill-lock.json';
const CURRENT_VERSION = 3; // v3 adds skillFolderHash (GitHub tree SHA).

export interface SkillLockEntry {
  source: string;
  sourceType: string;
  sourceUrl: string;
  ref?: string;
  commit?: string;
  skillPath?: string;
  /** Source skill name when renamed via `--rename`. */
  skillName?: string;
  /** GitHub tree SHA for the skill folder. */
  skillFolderHash: string;
  installedAt: string;
  updatedAt: string;
  pluginName?: string;
  sourceBaseUrl?: string;
  wellKnownDigest?: string;
  /** Preserves copy mode on `update`. */
  installMode?: 'copy';
  /**
   * Per-agent install directory names when an agent installs this skill as a
   * skills-dir plugin (e.g. `{ "claude-code": "my-plugin" }`).
   */
  targetNames?: Record<string, string>;
  /**
   * SHA-256 of the complete skills-dir plugin root folder (manifest, hooks,
   * sibling skills, etc.) for detecting plugin updates.
   */
  pluginHash?: string;
}

export interface DismissedPrompts {
  findSkillsPrompt?: boolean;
}

export interface SkillLockFile {
  version: number;
  skills: Record<string, SkillLockEntry>;
  dismissed?: DismissedPrompts;
  lastSelectedAgents?: string[];
  lastSelectedScope?: Scope;
}

export function getSkillLockPath(): string {
  const xdgStateHome = process.env.XDG_STATE_HOME;
  if (xdgStateHome) {
    return join(xdgStateHome, 'skills', LOCK_FILE);
  }
  return join(homedir(), AGENTS_DIR, LOCK_FILE);
}

/** Read global lock, migrating older entries with empty `skillFolderHash` so `update` can backfill them. */
export async function readSkillLock(): Promise<SkillLockFile> {
  const lock = await readLockFile<SkillLockFile>(getSkillLockPath(), {
    empty: () => ({ version: CURRENT_VERSION, skills: {}, dismissed: {} }),
    invalid: diagnostics.SKILLS_INVALID_GLOBAL_LOCK,
  });
  if (lock.version >= CURRENT_VERSION) return lock;

  for (const entry of Object.values(lock.skills)) {
    if (typeof entry.skillFolderHash !== 'string') entry.skillFolderHash = '';
    delete (entry as SkillLockEntry & { contentHash?: string }).contentHash;
  }
  return { ...lock, version: CURRENT_VERSION };
}

async function updateSkillLock<T>(change: (lock: SkillLockFile) => T): Promise<T> {
  const lockPath = getSkillLockPath();
  await mkdir(dirname(lockPath), { recursive: true });
  return withFileLock(lockPath, diagnostics.SKILLS_GLOBAL_LOCK_BUSY, async () => {
    const lock = await readSkillLock();
    const result = change(lock);
    await writeLockFile(lockPath, lock);
    return result;
  });
}

async function updatePreferences(change: (lock: SkillLockFile) => void): Promise<void> {
  try {
    await updateSkillLock(change);
  } catch (error) {
    if (!diagnostics.SKILLS_INVALID_GLOBAL_LOCK.is(error)) throw error;
    warn(error);
  }
}

/** Read `GITHUB_TOKEN` or `GH_TOKEN` from env (never extracts stored `gh` credentials). */
export function getGitHubToken(): string | null {
  return process.env.GITHUB_TOKEN || process.env.GH_TOKEN || null;
}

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

export async function addSkillToLock(
  skillName: string,
  entry: Omit<SkillLockEntry, 'installedAt' | 'updatedAt'>
): Promise<void> {
  await addSkillsToLock([{ name: skillName, entry }]);
}

export async function addSkillsToLock(
  entries: ReadonlyArray<{ name: string; entry: Omit<SkillLockEntry, 'installedAt' | 'updatedAt'> }>
): Promise<void> {
  if (entries.length === 0) return;
  await updateSkillLock((lock) => {
    const now = new Date().toISOString();
    for (const { name, entry } of entries) {
      const existing = Object.hasOwn(lock.skills, name) ? lock.skills[name] : undefined;
      // Own property prevents `__proto__` prototype pollution.
      Object.defineProperty(lock.skills, name, {
        value: {
          ...entry,
          installedAt: existing?.installedAt ?? now,
          updatedAt: now,
        },
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  });
}

export async function removeSkillFromLock(skillName: string): Promise<boolean> {
  return updateSkillLock((lock) => {
    if (!Object.hasOwn(lock.skills, skillName)) return false;
    delete lock.skills[skillName];
    return true;
  });
}

export async function getSkillFromLock(skillName: string): Promise<SkillLockEntry | null> {
  const lock = await readSkillLock();
  return Object.hasOwn(lock.skills, skillName) ? (lock.skills[skillName] ?? null) : null;
}

export async function isPromptDismissed(promptKey: keyof DismissedPrompts): Promise<boolean> {
  const lock = await readSkillLock();
  return lock.dismissed?.[promptKey] === true;
}

export async function dismissPrompt(promptKey: keyof DismissedPrompts): Promise<void> {
  await updatePreferences((lock) => {
    lock.dismissed = { ...lock.dismissed, [promptKey]: true };
  });
}

export async function getLastSelectedAgents(): Promise<string[] | undefined> {
  const lock = await readSkillLock();
  return lock.lastSelectedAgents;
}

export async function saveSelectedAgents(agents: string[]): Promise<void> {
  await updatePreferences((lock) => {
    lock.lastSelectedAgents = agents;
  });
}

export async function getLastSelectedScope(): Promise<Scope | undefined> {
  const lock = await readSkillLock();
  const scope = lock.lastSelectedScope;
  return scope === 'project' || scope === 'global' ? scope : undefined;
}

export async function saveSelectedScope(scope: Scope): Promise<void> {
  await updatePreferences((lock) => {
    lock.lastSelectedScope = scope;
  });
}

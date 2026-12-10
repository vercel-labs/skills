import { mkdir } from 'fs/promises';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { diagnostics, warn } from '../diagnostics.ts';
import { readLockFile, withFileLock, writeLockFile } from './file.ts';

const AGENTS_DIR = '.agents';
const LOCK_FILE = '.skill-lock.json';
const CURRENT_VERSION = 3; // Bumped from 2 to 3 for folder hash support (GitHub tree SHA)

export interface SkillLockEntry {
  /** Normalized source identifier (e.g., "owner/repo", "mintlify/bun.com") */
  source: string;
  /** The provider/source type (e.g., "github", "mintlify", "huggingface", "local") */
  sourceType: string;
  /** The original URL used to install the skill (for re-fetching updates) */
  sourceUrl: string;
  /** Branch or tag ref used for installation (for ref-aware updates) */
  ref?: string;
  /** Git commit the skill was installed from; `update` moves it forward. Unset for non-Git sources. */
  commit?: string;
  /** Subpath within the source repo, if applicable */
  skillPath?: string;
  /**
   * Name of the skill in its source when installed under another name (`add --rename`);
   * the lock key is the installed name. Omitted otherwise.
   */
  skillName?: string;
  /** GitHub tree SHA for the entire skill folder (changes when any file changes). */
  skillFolderHash: string;
  /** ISO timestamp when the skill was first installed */
  installedAt: string;
  /** ISO timestamp when the skill was last updated */
  updatedAt: string;
  /** Name of the plugin this skill belongs to (if any) */
  pluginName?: string;
  sourceBaseUrl?: string;
  wellKnownDigest?: string;
  /** Set when the user chose copies over symlinks, so `update` reinstalls copies. */
  installMode?: 'copy';
}

export interface DismissedPrompts {
  findSkillsPrompt?: boolean;
}

export interface SkillLockFile {
  version: number;
  skills: Record<string, SkillLockEntry>;
  dismissed?: DismissedPrompts;
  lastSelectedAgents?: string[];
}

/**
 * Global skill lock file path: `$XDG_STATE_HOME/skills/.skill-lock.json` when set,
 * otherwise `~/.agents/.skill-lock.json`.
 */
export function getSkillLockPath(): string {
  const xdgStateHome = process.env.XDG_STATE_HOME;
  if (xdgStateHome) {
    return join(xdgStateHome, 'skills', LOCK_FILE);
  }
  return join(homedir(), AGENTS_DIR, LOCK_FILE);
}

/**
 * Older lock files store the same source fields but no `skillFolderHash`.
 * Keep their entries so `list` and `remove` still see the skills, and let
 * `update` refresh each GitHub entry once to fill in the missing hash.
 */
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

/**
 * Read, change, and write the global lock while holding its file lock, so
 * concurrent `skills` processes do not drop each other's changes.
 */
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

/** Preferences are optional: an invalid lock only warns instead of failing the command. */
async function updatePreferences(change: (lock: SkillLockFile) => void): Promise<void> {
  try {
    await updateSkillLock(change);
  } catch (error) {
    if (!diagnostics.SKILLS_INVALID_GLOBAL_LOCK.is(error)) throw error;
    warn(error);
  }
}

/**
 * Get GitHub token from user's environment (`GITHUB_TOKEN`, then `GH_TOKEN`).
 * Stored credentials are deliberately not extracted from the GitHub CLI; callers
 * fall back to a normal Git clone or `gh api` when no explicit token is set.
 */
export function getGitHubToken(): string | null {
  return process.env.GITHUB_TOKEN || process.env.GH_TOKEN || null;
}

/**
 * Get a Gitea/Forgejo personal access token from `GITEA_TOKEN`.
 * Values with whitespace or control characters are rejected rather than
 * interpolated into headers or git config.
 */
export function getGiteaToken(): string | null {
  const token = process.env.GITEA_TOKEN?.trim();
  return token && !/[\s\u0000-\u001f\u007f]/.test(token) ? token : null;
}

/**
 * `Authorization` header value for Gitea HTTP and git requests. Gitea accepts
 * a personal access token as the HTTP Basic username.
 */
export function giteaAuthorizationHeader(token: string | null = getGiteaToken()): string | null {
  return token ? `Basic ${Buffer.from(`${token}:`, 'utf8').toString('base64')}` : null;
}

/**
 * Fetch the tree SHA (folder hash) for a skill folder using GitHub's Trees API.
 */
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

/**
 * Add or update multiple skill entries in the lock file in one lock acquisition and write.
 */
export async function addSkillsToLock(
  entries: ReadonlyArray<{ name: string; entry: Omit<SkillLockEntry, 'installedAt' | 'updatedAt'> }>
): Promise<void> {
  if (entries.length === 0) return;
  await updateSkillLock((lock) => {
    const now = new Date().toISOString();
    for (const { name, entry } of entries) {
      const existing = Object.hasOwn(lock.skills, name) ? lock.skills[name] : undefined;
      // Define as an own property so untrusted skill names like "__proto__" cannot mutate Object.prototype.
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

import { mkdir, realpath } from 'fs/promises';
import { join, dirname } from 'path';
import { homedir } from 'os';
import { diagnostics, warn } from '../diagnostics.ts';
import { readLockFile, withFileLock, writeLockFile } from './file.ts';

const AGENTS_DIR = '.agents';
const LOCK_FILE = '.skill-lock.json';
const CURRENT_VERSION = 3; // Bumped from 2 to 3 for folder hash support (GitHub tree SHA)

/**
 * Represents a single installed skill entry in the lock file.
 */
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
   * Name of the skill in its source, when it is installed under another name
   * (`add --rename`); the lock key is the installed name. Omitted otherwise.
   */
  skillName?: string;
  /**
   * GitHub tree SHA for the entire skill folder.
   * This hash changes when ANY file in the skill folder changes.
   * Fetched via GitHub Trees API by the telemetry server.
   */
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

/**
 * Tracks dismissed prompts so they're not shown again.
 */
export interface DismissedPrompts {
  /** Dismissed the find-skills skill installation prompt */
  findSkillsPrompt?: boolean;
}

/**
 * The structure of the skill lock file.
 */
export interface SkillLockFile {
  /** Schema version for future migrations */
  version: number;
  /** Map of skill name to its lock entry */
  skills: Record<string, SkillLockEntry>;
  /** Tracks dismissed prompts */
  dismissed?: DismissedPrompts;
  /** Last selected agents for installation */
  lastSelectedAgents?: string[];
}

/**
 * Get the path to the global skill lock file.
 * Use $XDG_STATE_HOME/skills/.skill-lock.json if set.
 * otherwise fall back to ~/.agents/.skill-lock.json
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
function migrateLock(lock: SkillLockFile): SkillLockFile {
  if (lock.version >= CURRENT_VERSION) return lock;

  for (const entry of Object.values(lock.skills)) {
    if (typeof entry.skillFolderHash !== 'string') entry.skillFolderHash = '';
    delete (entry as SkillLockEntry & { contentHash?: string }).contentHash;
  }
  return { ...lock, version: CURRENT_VERSION };
}

export async function readSkillLock(): Promise<SkillLockFile> {
  const lock = await readLockFile<SkillLockFile>(getSkillLockPath(), {
    empty: createEmptyLockFile,
    invalid: diagnostics.SKILLS_INVALID_GLOBAL_LOCK,
  });
  return migrateLock(lock);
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
    // Write through a symlinked lock (e.g. one kept in dotfiles).
    const target = await realpath(lockPath).catch(() => lockPath);
    await writeLockFile(target, lock);
    return result;
  });
}

/**
 * Get GitHub token from user's environment.
 * Tries in order:
 * 1. GITHUB_TOKEN environment variable
 * 2. GH_TOKEN environment variable
 *
 * Stored credentials are deliberately not extracted from the GitHub CLI.
 * When no explicit API token is configured, callers can fall back to a normal
 * Git clone, which uses the user's existing Git credential helper or SSH setup.
 *
 * @returns The token string or null if not available
 */
export function getGitHubToken(): string | null {
  if (process.env.GITHUB_TOKEN) {
    return process.env.GITHUB_TOKEN;
  }
  if (process.env.GH_TOKEN) {
    return process.env.GH_TOKEN;
  }

  return null;
}

/**
 * Fetch the tree SHA (folder hash) for a skill folder using GitHub's Trees API.
 * This makes ONE API call to get the entire repo tree, then extracts the SHA
 * for the specific skill folder.
 *
 * @param ownerRepo - GitHub owner/repo (e.g., "vercel-labs/agent-skills")
 * @param skillPath - Path to skill folder or SKILL.md (e.g., "skills/react-best-practices/SKILL.md")
 * @param getToken - Optional lazy token resolver. Invoked only if the
 *                   unauthenticated request needs authentication.
 * @param ref - Optional branch/tag ref. Defaults to trying main then master.
 * @returns The tree SHA for the skill folder, or null if not found
 */
export async function fetchSkillFolderHash(
  ownerRepo: string,
  skillPath: string,
  getToken?: (() => string | null) | null,
  ref?: string
): Promise<string | null> {
  const { fetchRepoTree, getSkillFolderHashFromTree } = await import('../sources/blob.ts');
  const tree = await fetchRepoTree(ownerRepo, ref, getToken ?? undefined);
  if (!tree) return null;
  return getSkillFolderHashFromTree(tree, skillPath);
}

/**
 * Add or update a skill entry in the lock file.
 */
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

/**
 * Remove a skill from the lock file.
 */
export async function removeSkillFromLock(skillName: string): Promise<boolean> {
  return updateSkillLock((lock) => {
    if (!Object.hasOwn(lock.skills, skillName)) return false;
    delete lock.skills[skillName];
    return true;
  });
}

/**
 * Get a skill entry from the lock file.
 */
export async function getSkillFromLock(skillName: string): Promise<SkillLockEntry | null> {
  const lock = await readSkillLock();
  return lock.skills[skillName] ?? null;
}

/**
 * Create an empty lock file structure.
 */
function createEmptyLockFile(): SkillLockFile {
  return {
    version: CURRENT_VERSION,
    skills: {},
    dismissed: {},
  };
}

/**
 * Check if a prompt has been dismissed.
 */
export async function isPromptDismissed(promptKey: keyof DismissedPrompts): Promise<boolean> {
  const lock = await readSkillLock();
  return lock.dismissed?.[promptKey] === true;
}

/**
 * Mark a prompt as dismissed.
 */
export async function dismissPrompt(promptKey: keyof DismissedPrompts): Promise<void> {
  await updatePreferences((lock) => {
    lock.dismissed = { ...lock.dismissed, [promptKey]: true };
  });
}

/**
 * Get the last selected agents.
 */
export async function getLastSelectedAgents(): Promise<string[] | undefined> {
  const lock = await readSkillLock();
  return lock.lastSelectedAgents;
}

/**
 * Save the selected agents to the lock file.
 */
export async function saveSelectedAgents(agents: string[]): Promise<void> {
  await updatePreferences((lock) => {
    lock.lastSelectedAgents = agents;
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

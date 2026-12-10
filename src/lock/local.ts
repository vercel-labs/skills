import { createHash } from 'crypto';
import { existsSync } from 'fs';
import { readdir, readFile } from 'fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'path';
import { isDeepStrictEqual } from 'util';
import { diagnostics } from '../diagnostics.ts';
import { computeSkillFileHash, computeSkillFolderHash } from '../skills/hash.ts';
import { sanitizeName } from '../skills/sanitize.ts';
import { AGENTS_DIR, SKILLS_SUBDIR } from '../utils/constants.ts';
import { readLockFile, withFileLock, writeLockFile } from './file.ts';

export { computeSkillFileHash, computeSkillFolderHash };

const LOCAL_LOCK_FILE = 'skills-lock.json';
/** v2: computedHash is the portable hash from skills/hash.ts. v1 used a locale-dependent one. */
const CURRENT_VERSION = 2;

/**
 * A single skill entry in the local (project) lock file.
 * Intentionally minimal and timestamp-free so parallel branches adding
 * different skills produce non-overlapping JSON keys that git can auto-merge.
 */
export interface LocalSkillLockEntry {
  /** Where the skill came from: npm package name, owner/repo, local path, etc. */
  source: string;
  /** Original remote URL, when source was normalized for lock readability. */
  sourceUrl?: string;
  /** Branch or tag ref used for installation */
  ref?: string;
  /**
   * Git commit the skill was installed from. A restore fetches this commit
   * instead of the tip of `ref`; `update` moves it forward.
   */
  commit?: string;
  /** The provider/source type (e.g., "github", "node_modules", "local") */
  sourceType: string;
  /** Path to the skill's SKILL.md within the source repo or package root. */
  skillPath?: string;
  /** Name of the skill in its source when installed under another name (`add --rename`). */
  skillName?: string;
  /** Version of the npm package that shipped the skill (node_modules sources only). */
  version?: string;
  /** Package whose package.json `skills` field requested the skill; `.` is the project. */
  via?: string;
  /**
   * SHA-256 of the files the installer writes for the skill (`computeSkillFolderHash`).
   * Empty when a v1 lock was migrated and disk could not be verified against the v1 hash.
   */
  computedHash: string;
  /**
   * Narrows the hash to the root SKILL.md for blob installs that intentionally
   * exclude the rest of a root-level repository. Omitted means the whole skill
   * folder is hashed.
   */
  computedHashScope?: 'skill-file';
  /** Eve subagent targets this skill was installed into (`''` denotes the root agent). */
  subagents?: string[];
  /** Hash of the copy sync wrote to `agent/skills/<name>` (differs because Eve rewrites frontmatter). */
  eveHash?: string;
  wellKnownDigest?: string;
  /** Set when the user chose copies over symlinks, so `update` reinstalls copies. */
  installMode?: 'copy';
  /**
   * Per-agent install directory names when an agent installs this skill as a
   * skills-dir plugin (e.g. `{ "claude-code": "my-plugin" }`).
   */
  targetNames?: Record<string, string>;
  /**
   * SHA-256 of the complete skills-dir plugin root folder (manifest, hooks,
   * sibling skills, etc.) pinned for `--frozen-lockfile` and update checks.
   */
  pluginHash?: string;
}

/** Project-scoped lock file (`skills-lock.json`), written with sorted keys for clean diffs. */
export interface LocalSkillLockFile {
  version: number;
  skills: Record<string, LocalSkillLockEntry>;
}

export function getLocalLockPath(cwd?: string): string {
  return join(cwd || process.cwd(), LOCAL_LOCK_FILE);
}

/** Where a project skill is installed: `.agents/skills/<name>`. */
export function getInstalledSkillDir(skillName: string, cwd?: string): string {
  return join(cwd || process.cwd(), AGENTS_DIR, SKILLS_SUBDIR, sanitizeName(skillName));
}

function readRawLocalLock(lockPath: string): Promise<LocalSkillLockFile> {
  return readLockFile<LocalSkillLockFile>(lockPath, {
    empty: () => ({ version: CURRENT_VERSION, skills: {} }),
    invalid: diagnostics.SKILLS_INVALID_LOCAL_LOCK,
  });
}

function withLocalLock<T>(
  cwd: string | undefined,
  fn: (lockDir: string, lockPath: string) => Promise<T>
): Promise<T> {
  const lockDir = cwd || process.cwd();
  const lockPath = getLocalLockPath(lockDir);
  return withFileLock(lockPath, diagnostics.SKILLS_LOCAL_LOCK_BUSY, () => fn(lockDir, lockPath));
}

/** Pin commits against the lock as written, including paths from other platforms. */
export async function readLocalLockForPinning(cwd?: string): Promise<LocalSkillLockFile> {
  const lockPath = getLocalLockPath(cwd);
  const lock = await readRawLocalLock(lockPath);
  if (lock.version !== CURRENT_VERSION) {
    throw diagnostics.SKILLS_INVALID_LOCAL_LOCK({
      path: lockPath,
      reason: `expected version ${CURRENT_VERSION} to record commits, found version ${lock.version}`,
    });
  }
  return lock;
}

/**
 * Read the local skill lock file, migrating v1 entries to v2 without network access.
 * Disk is trusted during migration only when it still matches the locked v1 hash;
 * otherwise `computedHash` is left empty so frozen installs fail and normal installs refetch.
 */
export async function readLocalLock(
  cwd?: string,
  { persistMigration = false }: { persistMigration?: boolean } = {}
): Promise<LocalSkillLockFile> {
  const lockDir = cwd || process.cwd();
  const lockPath = getLocalLockPath(lockDir);
  const parsed = await readRawLocalLock(lockPath);

  if (parsed.version !== CURRENT_VERSION && parsed.version !== 1) {
    throw diagnostics.SKILLS_INVALID_LOCAL_LOCK({
      path: lockPath,
      reason: `unsupported lock version ${parsed.version} (expected ${CURRENT_VERSION})`,
    });
  }

  for (const entry of Object.values(parsed.skills)) {
    if (entry.sourceType === 'local' && !isAbsolute(entry.source)) {
      entry.source = resolve(lockDir, entry.source);
    }
  }

  if (parsed.version === 1) {
    await Promise.all(
      Object.entries(parsed.skills).map(async ([name, entry]) => {
        const skillDir = getInstalledSkillDir(name, lockDir);
        if (!entry.computedHash || !(await hasSkillMdEntry(skillDir))) {
          entry.computedHash = '';
          return;
        }
        try {
          const legacyHash = await computeLegacySkillFolderHash(skillDir);
          entry.computedHash =
            legacyHash === entry.computedHash ? await computeSkillFolderHash(skillDir) : '';
        } catch {
          entry.computedHash = '';
        }
      })
    );
    parsed.version = CURRENT_VERSION;
    if (persistMigration) await writeLocalLock(parsed, lockDir);
  }

  return parsed;
}

async function hasSkillMdEntry(dir: string): Promise<boolean> {
  if (existsSync(join(dir, 'SKILL.md'))) return true;
  const entries = await readdir(dir).catch(() => []);
  const match = entries.find((name) => name.toLowerCase() === 'skill.md');
  return match !== undefined && existsSync(join(dir, match));
}

/**
 * The v1 computedHash, kept only to verify entries when migrating a v1 lock:
 * regular files except under `.git/` and `node_modules/`, sorted with
 * `localeCompare`, hashed as path then content with no framing.
 */
export async function computeLegacySkillFolderHash(skillDir: string): Promise<string> {
  const files: Array<{ relativePath: string; content: Buffer }> = [];
  const collect = async (currentDir: string): Promise<void> => {
    const entries = await readdir(currentDir, { withFileTypes: true });
    await Promise.all(
      entries.map(async (entry) => {
        const fullPath = join(currentDir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === '.git' || entry.name === 'node_modules') return;
          await collect(fullPath);
        } else if (entry.isFile()) {
          const relativePath = relative(skillDir, fullPath).split('\\').join('/');
          files.push({ relativePath, content: await readFile(fullPath) });
        }
      })
    );
  };
  await collect(skillDir);
  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(file.relativePath);
    hash.update(file.content);
  }
  return hash.digest('hex');
}

/**
 * Compare an installed skill against its lock entry: `missing` without SKILL.md,
 * `modified` when the files no longer hash to `computedHash` or no hash exists,
 * otherwise `tracked`.
 */
export async function getLockedSkillState(
  skillName: string,
  entry: Pick<LocalSkillLockEntry, 'computedHash'>,
  cwd?: string,
  dir: string = getInstalledSkillDir(skillName, cwd)
): Promise<'tracked' | 'missing' | 'modified'> {
  if (!(await hasSkillMdEntry(dir))) return 'missing';
  // Empty hash means disk could not be verified when a v1 lock was migrated.
  if (!entry.computedHash) return 'modified';
  const hash = await computeSkillFolderHash(dir).catch(() => null);
  return hash === entry.computedHash ? 'tracked' : 'modified';
}

function getPortableLocalSource(source: string, lockDir: string): string {
  const absoluteSource = isAbsolute(source) ? source : resolve(lockDir, source);
  const relativeSource = relative(lockDir, absoluteSource);

  // Different Windows drives cannot be represented as a relative path.
  if (isAbsolute(relativeSource)) {
    return absoluteSource.split(sep).join('/');
  }

  const portableSource = relativeSource.split(sep).join('/');
  if (!portableSource) return '.';
  if (portableSource === '..' || portableSource.startsWith('../')) return portableSource;
  return `./${portableSource}`;
}

async function writeLocalLockUnlocked(
  lock: LocalSkillLockFile,
  lockDir: string,
  lockPath: string
): Promise<void> {
  const skills = Object.fromEntries(
    Object.entries(lock.skills).map(([key, entry]): [string, LocalSkillLockEntry] => [
      key,
      entry.sourceType === 'local'
        ? { ...entry, source: getPortableLocalSource(entry.source, lockDir) }
        : entry,
    ])
  );
  await writeLockFile(lockPath, { version: lock.version, skills });
}

export async function writeLocalLock(lock: LocalSkillLockFile, cwd?: string): Promise<void> {
  await withLocalLock(cwd, (lockDir, lockPath) => writeLocalLockUnlocked(lock, lockDir, lockPath));
}

export async function addSkillToLocalLock(
  skillName: string,
  entry: LocalSkillLockEntry,
  cwd?: string
): Promise<void> {
  await addSkillsToLocalLock([{ name: skillName, entry }], cwd);
}

/**
 * Add or update multiple skill entries in the local lock file in one lock acquisition and write.
 */
export async function addSkillsToLocalLock(
  entries: ReadonlyArray<{ name: string; entry: LocalSkillLockEntry }>,
  cwd?: string
): Promise<void> {
  if (entries.length === 0) return;
  await withLocalLock(cwd, async (lockDir, lockPath) => {
    const lock = await readLocalLock(lockDir);
    const updatedSkills = { ...lock.skills };
    for (const { name, entry } of entries) {
      // Define as an own property so untrusted skill names like "__proto__" cannot mutate Object.prototype.
      Object.defineProperty(updatedSkills, name, {
        value: entry,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    lock.skills = updatedSkills;
    await writeLocalLockUnlocked(lock, lockDir, lockPath);
  });
}

export async function removeSkillFromLocalLock(skillName: string, cwd?: string): Promise<boolean> {
  return withLocalLock(cwd, async (lockDir, lockPath) => {
    const lock = await readLocalLock(lockDir);
    if (!Object.hasOwn(lock.skills, skillName)) return false;
    delete lock.skills[skillName];
    await writeLocalLockUnlocked(lock, lockDir, lockPath);
    return true;
  });
}

/** Pin entries that still match what the caller verified before fetching. */
export async function pinLocalSkillCommits(
  pins: readonly { name: string; entry: LocalSkillLockEntry; commit: string }[],
  cwd?: string
): Promise<number> {
  if (pins.length === 0) return 0;
  return withLocalLock(cwd, async (_lockDir, lockPath) => {
    const lock = await readLocalLockForPinning(cwd);
    let pinnedCount = 0;
    for (const { name, entry, commit } of pins) {
      const current = lock.skills[name];
      if (!current || current.commit || !isDeepStrictEqual(current, entry)) continue;
      lock.skills[name] = { ...current, commit };
      pinnedCount++;
    }
    if (pinnedCount > 0) await writeLockFile(lockPath, lock);
    return pinnedCount;
  });
}

/**
 * Why recording `entry` for `skillName` would change the lock, or null when
 * it matches what is locked. Drives `--frozen-lockfile`.
 */
export function lockChangeReason(
  lock: LocalSkillLockFile,
  skillName: string,
  entry: Pick<LocalSkillLockEntry, 'computedHash' | 'version' | 'pluginHash' | 'targetNames'>
): string | null {
  const locked = lock.skills[skillName];
  if (!locked) return `${skillName} is not in skills-lock.json`;
  if (!locked.computedHash) {
    return `${skillName} has no content hash in skills-lock.json (migrated from version 1, and the installed skill was missing or did not match)`;
  }
  if (locked.computedHash !== entry.computedHash) {
    return `${skillName} has changed since skills-lock.json was written`;
  }
  if (locked.version !== entry.version) {
    return `${skillName} comes from version ${entry.version ?? 'unknown'}, skills-lock.json has ${locked.version ?? 'unknown'}`;
  }
  if (entry.pluginHash !== undefined) {
    if (!locked.pluginHash) {
      return `${skillName} installs a skills-dir plugin that is not pinned in skills-lock.json`;
    }
    if (locked.pluginHash !== entry.pluginHash) {
      return `${skillName} plugin contents have changed since skills-lock.json was written`;
    }
  }
  if (entry.targetNames) {
    for (const [agent, dest] of Object.entries(entry.targetNames)) {
      const lockedDest = locked.targetNames?.[agent];
      if (!lockedDest || sanitizeName(lockedDest) !== sanitizeName(dest)) {
        return `${skillName} plugin destination for ${agent} (${dest}) does not match skills-lock.json`;
      }
    }
  }
  return null;
}

export function frozenLockfileError(changes: string[]): string {
  return [
    'Cannot install with --frozen-lockfile because skills-lock.json is not up to date:',
    ...changes.map((change) => `  ${change}`),
    'Run again with --no-frozen-lockfile to update it.',
  ].join('\n');
}

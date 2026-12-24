import { createHash } from 'crypto';
import { existsSync } from 'fs';
import { readdir, readFile } from 'fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'path';
import { isDeepStrictEqual } from 'util';
import { diagnostics } from '../diagnostics.ts';
import { computeSkillFileHash, computeSkillFolderHash } from '../skills/hash.ts';
import { sanitizeName } from '../skills/sanitize.ts';
import { AGENTS_DIR, SKILLS_SUBDIR } from '../utils/constants.ts';
import { readLockFile, stringifyLock, withFileLock, writeLockFile } from './file.ts';

export { computeSkillFileHash, computeSkillFolderHash };

const LOCAL_LOCK_FILE = 'skills-lock.json';
/** v2 uses portable `skills/hash.ts` (v1 was locale-dependent). */
const CURRENT_VERSION = 2;

/** Project lock entry (timestamp-free so parallel branches auto-merge without conflicts). */
export interface LocalSkillLockEntry {
  source: string;
  sourceUrl?: string;
  ref?: string;
  /** Installed Git commit; restore pins to it and `update` advances it. */
  commit?: string;
  sourceType: string;
  skillPath?: string;
  /** Source skill name when renamed via `--rename`. */
  skillName?: string;
  version?: string;
  /** Declaring package name for `package.json` `skills` (`.` for project). */
  via?: string;
  /** SHA-256 of installed files; empty for unverified v1 migrations. */
  computedHash: string;
  /** Hash root `SKILL.md` only (for root-level blob installs); omitted hashes the whole folder. */
  computedHashScope?: 'skill-file';
  /** Eve subagent targets (`''` = root agent). */
  subagents?: string[];
  /** Hash of Eve's `agent/skills/<name>` copy (differs after frontmatter rewrite). */
  eveHash?: string;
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
   * sibling skills, etc.) pinned for `--frozen-lockfile` and update checks.
   */
  pluginHash?: string;
}

export interface LocalSkillLockFile {
  version: number;
  skills: Record<string, LocalSkillLockEntry>;
}

export function getLocalLockPath(cwd?: string): string {
  return join(cwd || process.cwd(), LOCAL_LOCK_FILE);
}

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

async function readAndMigrateLocalLockUnlocked(
  lockDir: string,
  lockPath: string
): Promise<{ lock: LocalSkillLockFile; migrated: boolean }> {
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
    return { lock: parsed, migrated: true };
  }

  return { lock: parsed, migrated: false };
}

/** Read local lock, migrating v1 -> v2 offline (leaves `computedHash` empty if disk fails v1 verification). */
export async function readLocalLock(
  cwd?: string,
  { persistMigration = false }: { persistMigration?: boolean } = {}
): Promise<LocalSkillLockFile> {
  const lockDir = cwd || process.cwd();
  const lockPath = getLocalLockPath(lockDir);
  if (persistMigration) {
    const raw = await readRawLocalLock(lockPath);
    if (raw.version === 1) {
      return withLocalLock(lockDir, async (dir, path) => {
        const { lock, migrated } = await readAndMigrateLocalLockUnlocked(dir, path);
        if (migrated) await writeLocalLockUnlocked(lock, dir, path);
        return lock;
      });
    }
  }
  const { lock } = await readAndMigrateLocalLockUnlocked(lockDir, lockPath);
  return lock;
}

async function hasSkillMdEntry(dir: string): Promise<boolean> {
  if (existsSync(join(dir, 'SKILL.md'))) return true;
  const entries = await readdir(dir).catch(() => []);
  const match = entries.find((name) => name.toLowerCase() === 'skill.md');
  return match !== undefined && existsSync(join(dir, match));
}

/** Legacy v1 hash (`localeCompare`, unframed path+content) kept for v1 lock migration checks. */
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

export async function getLockedSkillState(
  skillName: string,
  entry: Pick<LocalSkillLockEntry, 'computedHash'>,
  cwd?: string,
  dir: string = getInstalledSkillDir(skillName, cwd)
): Promise<'tracked' | 'missing' | 'modified'> {
  if (!(await hasSkillMdEntry(dir))) return 'missing';
  if (!entry.computedHash) return 'modified';
  const hash = await computeSkillFolderHash(dir).catch(() => null);
  return hash === entry.computedHash ? 'tracked' : 'modified';
}

function getPortableLocalSource(source: string, lockDir: string): string {
  const absoluteSource = isAbsolute(source) ? source : resolve(lockDir, source);
  const relativeSource = relative(lockDir, absoluteSource);

  // Cross-drive Windows paths cannot be relative.
  if (isAbsolute(relativeSource)) {
    return absoluteSource.split(sep).join('/');
  }

  const portableSource = relativeSource.split(sep).join('/');
  if (!portableSource) return '.';
  if (portableSource === '..' || portableSource.startsWith('../')) return portableSource;
  return `./${portableSource}`;
}

function normalizeLockEntry(entry: LocalSkillLockEntry, lockDir: string): LocalSkillLockEntry {
  return entry.sourceType === 'local'
    ? { ...entry, source: getPortableLocalSource(entry.source, lockDir) }
    : entry;
}

async function writeLocalLockUnlocked(
  lock: LocalSkillLockFile,
  lockDir: string,
  lockPath: string
): Promise<void> {
  const skills = Object.fromEntries(
    Object.entries(lock.skills).map(([key, entry]): [string, LocalSkillLockEntry] => [
      key,
      normalizeLockEntry(entry, lockDir),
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

/** Add or update several lock entries in one write; skips writing if all entries already match. */
export async function addSkillsToLocalLock(
  entries: ReadonlyArray<{ name: string; entry: LocalSkillLockEntry }>,
  cwd?: string
): Promise<boolean> {
  if (entries.length === 0) return false;
  const merged = new Map<string, LocalSkillLockEntry>();
  for (const { name, entry } of entries) merged.set(name, entry);

  return withLocalLock(cwd, async (lockDir, lockPath) => {
    const lock = await readLocalLock(lockDir);
    const changed = [...merged.entries()].filter(([name, entry]) => {
      if (!Object.hasOwn(lock.skills, name)) return true;
      return (
        stringifyLock(normalizeLockEntry(lock.skills[name]!, lockDir)) !==
        stringifyLock(normalizeLockEntry(entry, lockDir))
      );
    });
    if (changed.length === 0) return false;

    const updatedSkills = { ...lock.skills };
    for (const [name, entry] of changed) {
      // Own property prevents `__proto__` prototype pollution.
      Object.defineProperty(updatedSkills, name, {
        value: entry,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    lock.skills = updatedSkills;
    await writeLocalLockUnlocked(lock, lockDir, lockPath);
    return true;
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

/** Reason `entry` differs from the lock, or `null` if unchanged (used by `--frozen-lockfile`). */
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

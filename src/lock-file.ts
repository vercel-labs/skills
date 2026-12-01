/**
 * File handling shared by the project lock (`skills-lock.json`) and the global
 * lock (`~/.agents/.skill-lock.json`): reading and validating, writing with
 * sorted keys, atomic replacement, and a cross-process mutex for updates.
 * The schemas themselves live in `local-lock.ts` and `skill-lock.ts`.
 */
import {
  access,
  link,
  open,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from 'fs/promises';
import type { Stats } from 'fs';
import { constants } from 'fs';
import { randomBytes } from 'crypto';
import { resolve } from 'path';

/** The fields every lock file has. */
export interface LockFileShape {
  version: number;
  skills: Record<string, unknown>;
}

export function isNodeErrorCode(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && 'code' in error && codes.includes(String(error.code));
}

/**
 * Read and validate a lock file. Returns `empty()` when it does not exist and
 * throws `invalid(...)` when it is not JSON or lacks `version` and `skills`:
 * treating such a file as empty would let the next write drop every entry.
 */
export async function readLockFile<T extends LockFileShape>(
  path: string,
  {
    empty,
    invalid,
  }: {
    empty: () => T;
    invalid: (params: { path: string; reason: string; cause?: unknown }) => Error;
  }
): Promise<T> {
  let content: string;
  try {
    content = await readFile(path, 'utf-8');
  } catch (error) {
    if (isNodeErrorCode(error, 'ENOENT')) return empty();
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'not valid JSON';
    throw invalid({ path, reason, cause: error });
  }

  if (!isLockFileShape(parsed)) {
    throw invalid({ path, reason: 'expected an object with "version" and "skills"' });
  }
  return parsed as T;
}

function isLockFileShape(value: unknown): value is LockFileShape {
  return (
    typeof value === 'object' &&
    value !== null &&
    'version' in value &&
    typeof value.version === 'number' &&
    'skills' in value &&
    typeof value.skills === 'object' &&
    value.skills !== null
  );
}

/** Write a lock file atomically, with keys sorted at every level. */
export async function writeLockFile(path: string, lock: LockFileShape): Promise<void> {
  await writeFileAtomic(path, stringifyLock(lock) + '\n');
}

/**
 * Serialize a lock file with object keys sorted at every level, so the output
 * only depends on its content and diffs stay clean. Array order is kept.
 */
export function stringifyLock(lock: unknown): string {
  return JSON.stringify(
    lock,
    (_, value: unknown) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        : value,
    2
  );
}

export async function writeFileAtomic(path: string, content: string): Promise<void> {
  // Preserve write-permission errors on read-only lock files across POSIX (where rename mutates the parent dir).
  try {
    await access(path, constants.W_OK);
  } catch (error) {
    if (!isNodeErrorCode(error, 'ENOENT')) {
      throw error;
    }
  }

  // If `path` is a symlink (e.g. a shared lock tracked in another repo), the
  // rename must replace the link's target, not the link itself. Otherwise the
  // symlink is silently turned into a regular file and the real lock is left
  // stale. Resolve it once here so every caller gets the same behaviour.
  const target = await realpath(path).catch(() => path);
  const tempPath = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tempPath, content, 'utf-8');
    await renameWithWindowsRetry(tempPath, target);
  } catch (error) {
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}

async function renameWithWindowsRetry(src: string, dest: string): Promise<void> {
  const maxAttempts = process.platform === 'win32' ? 5 : 1;
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(src, dest);
      return;
    } catch (error) {
      if (attempt < maxAttempts && isNodeErrorCode(error, 'EPERM', 'EBUSY')) {
        await new Promise((r) => setTimeout(r, attempt * 15));
        continue;
      }
      throw error;
    }
  }
}

// The lock is held only for one read and one write, so a lock older than
// STALE_LOCK_MS was left by a crashed process. It must be shorter than the
// acquire timeout, or a waiter gives up before it may break the stale lock.
const LOCK_ACQUIRE_TIMEOUT_MS = 10_000;
const STALE_LOCK_MS = 5_000;

/**
 * Serialize lock file updates both in-process and across OS processes using
 * an exclusive companion `<path>.lock` file. Not reentrant: `fn` must not
 * take the same lock again.
 */
export async function withFileLock<T>(
  path: string,
  busy: (params: { path: string; cause?: unknown }) => Error,
  fn: () => Promise<T>
): Promise<T> {
  const mutexPath = `${resolve(path)}.lock`;
  const deadline = Date.now() + LOCK_ACQUIRE_TIMEOUT_MS;

  while (true) {
    try {
      const handle = await open(mutexPath, 'wx');
      await handle.close().catch(() => {});
      break;
    } catch (error) {
      // On Windows, creating the mutex while its previous holder is still
      // deleting it fails with EPERM/EBUSY instead of EEXIST. It is still held.
      const pendingDelete =
        process.platform === 'win32' && isNodeErrorCode(error, 'EPERM', 'EBUSY');
      if (!pendingDelete && !isNodeErrorCode(error, 'EEXIST')) throw error;
      const lockStat = await stat(mutexPath).catch(() => null);
      if (lockStat && Date.now() - lockStat.mtimeMs > STALE_LOCK_MS) {
        await breakStaleLock(mutexPath, lockStat);
        continue;
      }
      if (Date.now() >= deadline) {
        throw busy({ path: mutexPath, cause: error });
      }
      await new Promise((r) => setTimeout(r, 10 + Math.floor(Math.random() * 15)));
    }
  }

  try {
    return await fn();
  } finally {
    await unlink(mutexPath).catch(() => {});
  }
}

/**
 * Remove a stale lock without removing a live one. Moving it to a unique name
 * lets only one waiter claim it. If another waiter broke it first and a new
 * holder took the lock in between, the moved file is that live lock: put it back.
 */
async function breakStaleLock(mutexPath: string, stale: Stats): Promise<void> {
  const claimed = `${mutexPath}.${process.pid}.${randomBytes(6).toString('hex')}.stale`;
  try {
    await rename(mutexPath, claimed);
  } catch {
    return;
  }
  const moved = await stat(claimed).catch(() => null);
  if (moved && moved.mtimeMs !== stale.mtimeMs) await link(claimed, mutexPath).catch(() => {});
  await unlink(claimed).catch(() => {});
}

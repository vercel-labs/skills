/** Shared lock file I/O: validated read, sorted atomic write, and cross-process mutex. */
import { randomBytes } from 'crypto';
import type { Stats } from 'fs';
import { constants } from 'fs';
import { access, lstat, open, readFile, realpath, rename, unlink, writeFile } from 'fs/promises';
import { resolve } from 'path';
import { sanitizeMetadata } from '../skills/sanitize.ts';

export interface LockFileShape {
  version: number;
  skills: Record<string, unknown>;
}

const sleep = (ms: number) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
const randomSuffix = () => randomBytes(6).toString('hex');

export function isNodeErrorCode(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && 'code' in error && codes.includes(String(error.code));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Return why `value` is not a lock file, or undefined when it is one. */
function lockFileShapeError(value: unknown): string | undefined {
  if (!isPlainObject(value) || typeof value.version !== 'number' || !isPlainObject(value.skills)) {
    return 'expected an object with "version" and "skills"';
  }
  const { skills } = value;
  const badEntry = Object.keys(skills).find((name) => !isPlainObject(skills[name]));
  return badEntry === undefined
    ? undefined
    : `skill entry "${sanitizeMetadata(badEntry)}" is not an object`;
}

/** Read and validate a lock file; throws on corrupt JSON instead of returning empty (which would wipe entries on write). */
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

  const reason = lockFileShapeError(parsed);
  if (reason !== undefined) {
    throw invalid({ path, reason });
  }
  return parsed as T;
}

/** Deterministic JSON serialization with recursive key sorting (preserves array order). */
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

export async function writeLockFile(path: string, lock: LockFileShape): Promise<void> {
  await writeFileAtomic(path, stringifyLock(lock) + '\n');
}

export async function writeFileAtomic(path: string, content: string): Promise<void> {
  // Check write permission on POSIX, where rename checks parent dir permissions.
  try {
    await access(path, constants.W_OK);
  } catch (error) {
    if (!isNodeErrorCode(error, 'ENOENT')) throw error;
  }

  // Resolve symlink targets so atomic rename preserves dotfiles symlinks.
  const target = await realpath(path).catch(() => path);
  const tempPath = `${target}.${process.pid}.${randomSuffix()}.tmp`;
  try {
    await writeFile(tempPath, content, 'utf-8');
    const maxAttempts = process.platform === 'win32' ? 5 : 1;
    for (let attempt = 1; ; attempt++) {
      try {
        await rename(tempPath, target);
        return;
      } catch (error) {
        // Retry Windows EPERM/EBUSY from AV scanners or concurrent readers.
        if (attempt < maxAttempts && isNodeErrorCode(error, 'EPERM', 'EBUSY')) {
          await sleep(attempt * 15);
          continue;
        }
        throw error;
      }
    }
  } catch (error) {
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}

// STALE_LOCK_MS must stay below LOCK_ACQUIRE_TIMEOUT_MS so waiters can recover crashed locks.
const LOCK_ACQUIRE_TIMEOUT_MS = 10_000;
const STALE_LOCK_MS = 5_000;
const RECOVER_WAIT_TIMEOUT_MS = 2_000;

function isLockContentionError(error: unknown): boolean {
  // Windows reports EPERM/EBUSY instead of EEXIST while a previous holder deletes the file.
  const pendingDelete = process.platform === 'win32' && isNodeErrorCode(error, 'EPERM', 'EBUSY');
  return pendingDelete || isNodeErrorCode(error, 'EEXIST');
}

type RecoverLockOutcome = 'acquired' | 'unavailable' | 'busy';

/**
 * Serialize stale-lock recovery and ownership-checked release via a companion
 * `<mutexPath>.recover` file so two waiters never race to touch `mutexPath`
 * and a slow holder never unlinks a replacement lock.
 */
async function withRecoverLock(
  recoverPath: string,
  wait: boolean,
  fn: () => Promise<void>
): Promise<RecoverLockOutcome> {
  const deadline = Date.now() + RECOVER_WAIT_TIMEOUT_MS;
  while (true) {
    try {
      const handle = await open(recoverPath, 'wx');
      await handle.close().catch(() => {});
      break;
    } catch (error) {
      if (!isLockContentionError(error)) return 'unavailable';
      const recoverStat = await lstat(recoverPath).catch(() => null);
      if (recoverStat && !recoverStat.isFile()) return 'unavailable';
      if (Date.now() >= deadline) return 'busy';
      if (recoverStat && Date.now() - recoverStat.mtimeMs > STALE_LOCK_MS) {
        const removed = await unlink(recoverPath).then(
          () => true,
          () => false
        );
        if (removed && Date.now() < deadline) continue;
      }
      if (!wait || Date.now() >= deadline) return 'busy';
      await sleep(5 + Math.floor(Math.random() * 10));
    }
  }

  try {
    await fn();
    return 'acquired';
  } finally {
    await unlink(recoverPath).catch(() => {});
  }
}

/** Remove a stale mutex while holding `<mutexPath>.recover`, re-checking after acquisition. */
async function breakStaleLock(
  mutexPath: string,
  recoverPath: string,
  staleStat: Stats
): Promise<boolean> {
  let removed = false;
  await withRecoverLock(recoverPath, false, async () => {
    const currentStat = await lstat(mutexPath).catch(() => null);
    if (
      currentStat?.isFile() &&
      Date.now() - currentStat.mtimeMs > STALE_LOCK_MS &&
      currentStat.mtimeMs === staleStat.mtimeMs &&
      currentStat.ino === staleStat.ino
    ) {
      removed = await unlink(mutexPath).then(
        () => true,
        () => false
      );
    }
  });
  return removed;
}

/** Cross-process file mutex via exclusive `<path>.lock` (not reentrant). */
export async function withFileLock<T>(
  path: string,
  busy: (params: { path: string; cause?: unknown }) => Error,
  fn: () => Promise<T>
): Promise<T> {
  const mutexPath = `${resolve(path)}.lock`;
  const recoverPath = `${mutexPath}.recover`;
  const deadline = Date.now() + LOCK_ACQUIRE_TIMEOUT_MS;
  const token = `${process.pid}:${randomSuffix()}`;

  while (true) {
    try {
      const handle = await open(mutexPath, 'wx');
      try {
        await handle.writeFile(token, 'utf-8');
      } catch (writeError) {
        await handle.close().catch(() => {});
        await unlink(mutexPath).catch(() => {});
        throw writeError;
      }
      await handle.close().catch(() => {});
      break;
    } catch (error) {
      if (!isLockContentionError(error)) throw error;

      const lockStat = await lstat(mutexPath).catch(() => null);
      if (lockStat && !lockStat.isFile()) {
        throw busy({ path: mutexPath, cause: error });
      }
      if (Date.now() >= deadline) {
        throw busy({ path: mutexPath, cause: error });
      }
      if (lockStat && Date.now() - lockStat.mtimeMs > STALE_LOCK_MS) {
        const removed = await breakStaleLock(mutexPath, recoverPath, lockStat);
        if (removed && Date.now() < deadline) continue;
      }
      if (Date.now() >= deadline) {
        throw busy({ path: mutexPath, cause: error });
      }
      await sleep(10 + Math.floor(Math.random() * 15));
    }
  }

  const releaseOwnedMutex = async () => {
    const current = await readFile(mutexPath, 'utf-8').catch(() => null);
    if (current === token) {
      await unlink(mutexPath).catch(() => {});
    }
  };

  try {
    return await fn();
  } finally {
    const outcome = await withRecoverLock(recoverPath, true, releaseOwnedMutex);
    // If `<mutexPath>.recover` cannot be created (e.g. a directory occupies that path),
    // no stale-breaker can run either; still clean up our own mutex token directly.
    if (outcome === 'unavailable') {
      await releaseOwnedMutex();
    }
  }
}

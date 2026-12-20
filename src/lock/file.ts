/** Shared lock file I/O: validated read, sorted atomic write, and cross-process mutex. */
import { randomBytes } from 'crypto';
import type { Stats } from 'fs';
import { constants } from 'fs';
import { access, open, readFile, realpath, rename, stat, unlink, writeFile } from 'fs/promises';
import { resolve } from 'path';

export interface LockFileShape {
  version: number;
  skills: Record<string, unknown>;
}

const sleep = (ms: number) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
const randomSuffix = () => randomBytes(6).toString('hex');

export function isNodeErrorCode(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && 'code' in error && codes.includes(String(error.code));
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

  if (!isLockFileShape(parsed)) {
    throw invalid({ path, reason: 'expected an object with "version" and "skills"' });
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

/**
 * Serialize stale-lock recovery and ownership-checked release via a companion
 * `<mutexPath>.recover` file so two waiters never race to touch `mutexPath`
 * and a slow holder never unlinks a replacement lock.
 */
async function withRecoverLock(
  recoverPath: string,
  wait: boolean,
  fn: () => Promise<void>
): Promise<boolean> {
  const deadline = Date.now() + RECOVER_WAIT_TIMEOUT_MS;
  while (true) {
    try {
      const handle = await open(recoverPath, 'wx');
      await handle.close().catch(() => {});
      break;
    } catch (error) {
      if (!isLockContentionError(error)) return false;
      const recoverStat = await stat(recoverPath).catch(() => null);
      if (recoverStat && Date.now() - recoverStat.mtimeMs > STALE_LOCK_MS) {
        await unlink(recoverPath).catch(() => {});
        continue;
      }
      if (!wait || Date.now() >= deadline) return false;
      await sleep(5 + Math.floor(Math.random() * 10));
    }
  }

  try {
    await fn();
    return true;
  } finally {
    await unlink(recoverPath).catch(() => {});
  }
}

/** Remove a stale mutex while holding `<mutexPath>.recover`, re-checking after acquisition. */
async function breakStaleLock(
  mutexPath: string,
  recoverPath: string,
  staleStat: Stats
): Promise<void> {
  await withRecoverLock(recoverPath, false, async () => {
    const currentStat = await stat(mutexPath).catch(() => null);
    if (
      currentStat &&
      Date.now() - currentStat.mtimeMs > STALE_LOCK_MS &&
      currentStat.mtimeMs === staleStat.mtimeMs &&
      currentStat.ino === staleStat.ino
    ) {
      await unlink(mutexPath).catch(() => {});
    }
  });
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

      const lockStat = await stat(mutexPath).catch(() => null);
      if (lockStat && Date.now() - lockStat.mtimeMs > STALE_LOCK_MS) {
        await breakStaleLock(mutexPath, recoverPath, lockStat);
        continue;
      }
      if (Date.now() >= deadline) {
        throw busy({ path: mutexPath, cause: error });
      }
      await sleep(10 + Math.floor(Math.random() * 15));
    }
  }

  try {
    return await fn();
  } finally {
    await withRecoverLock(recoverPath, true, async () => {
      const current = await readFile(mutexPath, 'utf-8').catch(() => null);
      if (current === token) {
        await unlink(mutexPath).catch(() => {});
      }
    });
  }
}

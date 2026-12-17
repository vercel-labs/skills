/** Shared lock file I/O: validated read, sorted atomic write, and cross-process mutex. */
import { randomBytes } from 'crypto';
import type { Stats } from 'fs';
import { constants } from 'fs';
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

/** Claim stale mutex via unique rename; restore it if a new live holder took the lock first. */
async function breakStaleLock(mutexPath: string, staleStat: Stats): Promise<void> {
  const claimedPath = `${mutexPath}.${process.pid}.${randomSuffix()}.stale`;
  try {
    await rename(mutexPath, claimedPath);
  } catch {
    return;
  }
  const movedStat = await stat(claimedPath).catch(() => null);
  if (movedStat && movedStat.mtimeMs !== staleStat.mtimeMs) {
    await link(claimedPath, mutexPath).catch(() => {});
  }
  await unlink(claimedPath).catch(() => {});
}

/** Cross-process file mutex via exclusive `<path>.lock` (not reentrant). */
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
      // Windows reports EPERM/EBUSY instead of EEXIST while a previous holder deletes the mutex.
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
      await sleep(10 + Math.floor(Math.random() * 15));
    }
  }

  try {
    return await fn();
  } finally {
    await unlink(mutexPath).catch(() => {});
  }
}

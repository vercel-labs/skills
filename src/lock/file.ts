import { randomBytes } from 'crypto';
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

export type LockFileShape = { version: number; skills: Record<string, unknown> };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hex = () => randomBytes(6).toString('hex');
export const isNodeErrorCode = (e: unknown, ...codes: string[]): boolean =>
  e instanceof Error && 'code' in e && codes.includes(String(e.code));
export const writeLockFile = (path: string, lock: LockFileShape): Promise<void> =>
  writeFileAtomic(path, stringifyLock(lock) + '\n');
export const stringifyLock = (lock: unknown): string =>
  JSON.stringify(
    lock,
    (_, v: unknown) =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        : v,
    2
  );
export async function readLockFile<T extends LockFileShape>(
  path: string,
  {
    empty,
    invalid,
  }: { empty: () => T; invalid: (p: { path: string; reason: string; cause?: unknown }) => Error }
): Promise<T> {
  const raw = await readFile(path, 'utf-8').catch((e) => {
    if (isNodeErrorCode(e, 'ENOENT')) return null;
    throw e;
  });
  if (raw === null) return empty();
  let s: Partial<LockFileShape> | null;
  try {
    s = JSON.parse(raw) as Partial<LockFileShape> | null;
  } catch (e) {
    throw invalid({ path, reason: e instanceof Error ? e.message : 'not valid JSON', cause: e });
  }
  if (
    !s ||
    typeof s !== 'object' ||
    typeof s.version !== 'number' ||
    !s.skills ||
    typeof s.skills !== 'object'
  )
    throw invalid({ path, reason: 'expected an object with "version" and "skills"' });
  return s as T;
}
export async function writeFileAtomic(path: string, content: string): Promise<void> {
  await access(path, constants.W_OK).catch((e) => {
    if (!isNodeErrorCode(e, 'ENOENT')) throw e;
  });
  const target = await realpath(path).catch(() => path);
  const tmp = `${target}.${process.pid}.${hex()}.tmp`;
  try {
    await writeFile(tmp, content, 'utf-8');
    const max = process.platform === 'win32' ? 5 : 1;
    for (let i = 1; ; i++) {
      try {
        await rename(tmp, target);
        break;
      } catch (e) {
        if (i < max && isNodeErrorCode(e, 'EPERM', 'EBUSY')) await sleep(i * 15);
        else throw e;
      }
    }
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
}
export async function withFileLock<T>(
  path: string,
  busy: (p: { path: string; cause?: unknown }) => Error,
  fn: () => Promise<T>
): Promise<T> {
  const mutex = `${resolve(path)}.lock`;
  const deadline = Date.now() + 10_000;
  while (true) {
    try {
      await (await open(mutex, 'wx')).close().catch(() => {});
      break;
    } catch (e) {
      if (
        !(process.platform === 'win32' && isNodeErrorCode(e, 'EPERM', 'EBUSY')) &&
        !isNodeErrorCode(e, 'EEXIST')
      )
        throw e;
      const st = await stat(mutex).catch(() => null);
      if (st && Date.now() - st.mtimeMs > 5_000) {
        const claimed = `${mutex}.${process.pid}.${hex()}.stale`;
        if (
          await rename(mutex, claimed).then(
            () => true,
            () => false
          )
        ) {
          const moved = await stat(claimed).catch(() => null);
          if (moved && moved.mtimeMs !== st.mtimeMs) await link(claimed, mutex).catch(() => {});
          await unlink(claimed).catch(() => {});
        }
        continue;
      }
      if (Date.now() >= deadline) throw busy({ path: mutex, cause: e });
      await sleep(10 + Math.floor(Math.random() * 15));
    }
  }
  try {
    return await fn();
  } finally {
    await unlink(mutex).catch(() => {});
  }
}

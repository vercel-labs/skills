import { lstat, realpath } from 'fs/promises';
import { dirname, join, resolve } from 'path';

const cloneRoots = new Set<string>();

/**
 * Record a directory created by `cloneRepo()` as a trusted clone root for the
 * current process. Stored in memory (never on disk) so a local source cannot
 * forge clone provenance by shipping a marker file.
 */
export async function markClone(dir: string): Promise<void> {
  const real = await realpath(dir).catch(() => null);
  if (real) cloneRoots.add(real);
}

export async function unmarkClone(dir: string): Promise<void> {
  cloneRoots.delete(await realpath(dir).catch(() => resolve(dir)));
}

export async function findCloneRoot(path: string): Promise<string | null> {
  if (cloneRoots.size === 0) {
    return null;
  }
  let dir = await realpath(path);
  while (true) {
    if (cloneRoots.has(dir)) {
      return dir;
    }
    const gitEntry = await lstat(join(dir, '.git')).catch(() => null);
    if (gitEntry?.isDirectory()) {
      return null;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }
}

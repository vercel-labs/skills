import { lstat, realpath } from 'fs/promises';
import { dirname, join, resolve } from 'path';

const cloneRoots = new Set<string>();

export async function markClone(dir: string): Promise<void> {
  const real = await realpath(dir).catch(() => null);
  if (real) cloneRoots.add(real);
}
export async function unmarkClone(dir: string): Promise<void> {
  cloneRoots.delete(await realpath(dir).catch(() => resolve(dir)));
}
export async function findCloneRoot(path: string): Promise<string | null> {
  if (!cloneRoots.size) return null;
  for (let dir = await realpath(path), parent = ''; ; dir = parent) {
    if (cloneRoots.has(dir)) return dir;
    if ((await lstat(join(dir, '.git')).catch(() => null))?.isDirectory()) return null;
    if ((parent = dirname(dir)) === dir) return null;
  }
}

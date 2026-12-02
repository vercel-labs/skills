import { lstat, realpath, writeFile } from 'fs/promises';
import { dirname, join } from 'path';

const CLONE_MARKER = 'skills-clone';

export async function markClone(dir: string): Promise<void> {
  await writeFile(join(dir, '.git', CLONE_MARKER), '').catch(() => {});
}

export async function findCloneRoot(path: string): Promise<string | null> {
  let dir = await realpath(path);
  while (true) {
    const gitEntry = await lstat(join(dir, '.git')).catch(() => null);
    if (gitEntry?.isDirectory()) {
      const marker = await lstat(join(dir, '.git', CLONE_MARKER)).catch(() => null);
      return marker?.isFile() ? dir : null;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }
}

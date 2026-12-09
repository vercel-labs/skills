import { createHash } from 'crypto';
import { readdir, readFile, realpath, stat } from 'fs/promises';
import { join, relative, sep } from 'path';
import { findCloneRoot } from '../sources/clone-marker.ts';

const EXCLUDE_FILES = new Set(['metadata.json']);
const EXCLUDE_DIRS = new Set(['.git', '__pycache__', '__pypackages__']);
export type HashedFile = { path: string; content: Buffer | string };
export const isExcluded = (name: string, isDir = false): boolean =>
  EXCLUDE_FILES.has(name) || (isDir && EXCLUDE_DIRS.has(name));
export const isExcludedPath = (relPath: string): boolean => {
  const parts = relPath.split(/[\\/]/).filter(Boolean);
  return parts.some((p, i) => isExcluded(p, i < parts.length - 1));
};
const normEol = (b: Buffer): Buffer =>
  b.includes(0) || !b.includes('\r\n')
    ? b
    : Buffer.from(b.toString('latin1').replaceAll('\r\n', '\n'), 'latin1');
export const linkRoot = async (skillDir: string): Promise<string> =>
  (await findCloneRoot(skillDir)) ?? (await realpath(skillDir));
export const isAllowedLinkTarget = (root: string, target: string): boolean =>
  (target === root || target.startsWith(root + sep)) &&
  !relative(root, target)
    .split(sep)
    .some((p) => p.toLowerCase() === '.git');
export const computeSkillFolderHash = async (skillDir: string): Promise<string> =>
  hashSkillFiles(await collectSkillFolderFiles(skillDir));
export function hashSkillFiles(files: HashedFile[]): string {
  const entries = files
    .map((f) => ({
      path: Buffer.from(f.path.split('\\').join('/'), 'utf-8'),
      content: normEol(typeof f.content === 'string' ? Buffer.from(f.content, 'utf-8') : f.content),
    }))
    .sort((a, b) => Buffer.compare(a.path, b.path));
  const hash = createHash('sha256');
  for (const { path, content } of entries)
    hash.update(path).update('\0').update(String(content.length)).update('\0').update(content);
  return hash.digest('hex');
}
export async function collectSkillFolderFiles(skillDir: string): Promise<HashedFile[]> {
  const files: HashedFile[] = [];
  const root = await linkRoot(skillDir);
  const walk = async (dir: string, pfx: string, seen: ReadonlySet<string>): Promise<void> => {
    const realDir = await realpath(dir);
    if (seen.has(realDir)) return;
    const next = new Set(seen).add(realDir);
    await Promise.all(
      (await readdir(dir, { withFileTypes: true })).map(async (e) => {
        if (isExcluded(e.name, e.isDirectory())) return;
        const full = join(dir, e.name);
        const path = pfx + e.name;
        let isDir = e.isDirectory();
        if (e.isSymbolicLink()) {
          const target = await realpath(full).catch(() => null);
          if (!target || !isAllowedLinkTarget(root, target)) return;
          isDir = (await stat(target)).isDirectory();
          if (isDir && isExcluded(e.name, true)) return;
        } else if (!isDir && !e.isFile()) return;
        if (isDir) await walk(full, `${path}/`, next);
        else files.push({ path, content: await readFile(full) });
      })
    );
  };
  await walk(skillDir, '', new Set());
  return files;
}

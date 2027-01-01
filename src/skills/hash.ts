import { createHash } from 'crypto';
import { readdir, readFile, realpath, stat } from 'fs/promises';
import { join, relative, sep } from 'path';
import { findCloneRoot } from '../sources/clone-marker.ts';

/** `computedHash` for skills-lock.json (v2), documented in README.md ("Lock file content hash"). Bump lock version on change. */

const EXCLUDE_FILES = new Set(['metadata.json']);
const EXCLUDE_DIRS = new Set(['.git', '__pycache__', '__pypackages__']);

export function isExcluded(name: string, isDirectory: boolean = false): boolean {
  return EXCLUDE_FILES.has(name) || (isDirectory && EXCLUDE_DIRS.has(name));
}

export function isExcludedPath(relativePath: string): boolean {
  const parts = relativePath.split(/[\\/]/).filter(Boolean);
  return parts.some((part, index) => isExcluded(part, index < parts.length - 1));
}

export interface HashedFile {
  path: string;
  content: Buffer | string;
}

/** Replace CRLF with LF for text files (files without NUL bytes). */
function normalizeLineEndings(content: Buffer): Buffer {
  if (content.includes(0) || !content.includes('\r\n')) return content;
  return Buffer.from(content.toString('latin1').replaceAll('\r\n', '\n'), 'latin1');
}

/** SHA-256 over UTF-8 path-sorted files framed as `path NUL len NUL content` (CRLF -> LF in text). */
export function hashSkillFiles(files: HashedFile[]): string {
  const entries = files.map((file) => ({
    path: Buffer.from(file.path.split('\\').join('/'), 'utf-8'),
    content: normalizeLineEndings(
      typeof file.content === 'string' ? Buffer.from(file.content, 'utf-8') : file.content
    ),
  }));
  entries.sort((a, b) => Buffer.compare(a.path, b.path));

  const hash = createHash('sha256');
  for (const { path, content } of entries) {
    hash.update(path);
    hash.update('\0');
    hash.update(String(content.length));
    hash.update('\0');
    hash.update(content);
  }
  return hash.digest('hex');
}

/** Hash installable files in `skillDir` (follows safe in-root symlinks; skips excluded, broken, cyclic, `.git`, and escaping links). */
export async function computeSkillFolderHash(skillDir: string): Promise<string> {
  return hashSkillFiles(await collectSkillFolderFiles(skillDir));
}

export async function computeSkillFileHash(
  skillDir: string,
  skillFileName = 'SKILL.md'
): Promise<string> {
  const content = await readFile(join(skillDir, skillFileName));
  return hashSkillFiles([{ path: skillFileName, content }]);
}

export async function collectSkillFolderFiles(skillDir: string): Promise<HashedFile[]> {
  const cloneRoot = await findCloneRoot(skillDir);
  const realSkillDir = await realpath(skillDir);
  const root = cloneRoot ?? realSkillDir;
  const files: HashedFile[] = [];
  await collectFiles(skillDir, realSkillDir, '', root, new Set(), files);
  return files;
}

async function collectFiles(
  dir: string,
  realDir: string,
  prefix: string,
  root: string,
  ancestors: ReadonlySet<string>,
  results: HashedFile[]
): Promise<void> {
  if (ancestors.has(realDir)) return;
  const branch = new Set(ancestors).add(realDir);

  const entries = await readdir(dir, { withFileTypes: true });
  await Promise.all(
    entries.map(async (entry) => {
      if (isExcluded(entry.name, entry.isDirectory())) return;
      const fullPath = join(dir, entry.name);
      const relativePath = prefix + entry.name;
      let isDirectory = entry.isDirectory();
      let childRealPath: string | undefined;

      if (entry.isSymbolicLink()) {
        const target = await realpath(fullPath).catch(() => null);
        if (!target || !isAllowedLinkTarget(root, target)) {
          return;
        }
        isDirectory = (await stat(target)).isDirectory();
        if (isDirectory && isExcluded(entry.name, true)) return;
        childRealPath = target;
      } else if (!isDirectory && !entry.isFile()) {
        return;
      }

      if (isDirectory) {
        await collectFiles(
          fullPath,
          childRealPath ?? join(realDir, entry.name),
          `${relativePath}/`,
          root,
          branch,
          results
        );
      } else {
        results.push({ path: relativePath, content: await readFile(fullPath) });
      }
    })
  );
}

export async function linkRoot(skillDir: string): Promise<string> {
  return (await findCloneRoot(skillDir)) ?? (await realpath(skillDir));
}

/** True if realpath-resolved `target` stays inside `root` and outside any `.git` dir. */
export function isAllowedLinkTarget(root: string, target: string): boolean {
  if (target !== root && !target.startsWith(root + sep)) {
    return false;
  }
  return !relative(root, target)
    .split(sep)
    .some((part) => part.toLowerCase() === '.git');
}

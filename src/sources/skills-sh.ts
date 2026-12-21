import { createHash } from 'crypto';
import { lstat, readdir, readFile, realpath } from 'fs/promises';
import { join, posix, relative, sep } from 'path';

export const SKILLS_SH_CONFIG_FILE = 'skills.sh.json';

// Keep in sync with skills.sh leaderboard lib/telemetry/github-tarball.ts and lib/pack-tree-hash.ts.
const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf', '.zip', '.gz', '.tgz',
  '.mp4', '.mov', '.mp3', '.wav', '.woff', '.woff2', '.ttf', '.otf', '.wasm',
  '.parquet', '.arrow', '.pickle', '.pkl', '.npy', '.npz', '.model', '.onnx',
  '.pt', '.pth', '.h5', '.hdf5', '.safetensors',
]); // prettier-ignore

const EXCLUDED_SEGMENTS = new Set([
  '.git',
  'node_modules',
  '.next',
  'dist',
  'build',
  '__pycache__',
  '.venv',
  'venv',
]);

export function getSkillsShPackPath({ hostname, pathname }: URL): string | undefined {
  if (hostname !== 'skills.sh' && hostname !== 'www.skills.sh') return undefined;
  return pathname.match(/^\/p\/[^/]+/)?.[0];
}

/** Parse `skills.sh.json` `paths` into normalized repo-relative POSIX dirs (`./`-prefixed, in-repo, non-root). */
export function parseSkillsShPaths(content: string): string[] {
  let config: unknown;
  try {
    config = JSON.parse(content);
  } catch {
    return [];
  }

  if (!config || typeof config !== 'object' || Array.isArray(config)) return [];
  const paths = (config as { paths?: unknown }).paths;
  if (!Array.isArray(paths)) return [];

  const result: string[] = [];
  for (const entry of paths) {
    // Reject backslashes to block Windows traversal (`./a\..\..`).
    if (typeof entry !== 'string' || !entry.startsWith('./') || entry.includes('\\')) continue;

    const normalized = posix.normalize(entry).replace(/\/+$/, '');
    if (!normalized || normalized === '.' || normalized === '..') continue;
    if (normalized.startsWith('../') || posix.isAbsolute(normalized)) continue;

    if (!result.includes(normalized)) result.push(normalized);
  }
  return result;
}

export async function getSkillsShSearchDirs(basePath: string): Promise<string[]> {
  try {
    const [realBase, realConfig] = await Promise.all([
      realpath(basePath),
      realpath(join(basePath, SKILLS_SH_CONFIG_FILE)),
    ]);
    const basePrefix = realBase.endsWith(sep) ? realBase : realBase + sep;
    if (realConfig !== realBase && !realConfig.startsWith(basePrefix)) return [];
    const content = await readFile(realConfig, 'utf-8');
    return parseSkillsShPaths(content).map((dir) => join(basePath, dir));
  } catch {
    return [];
  }
}

function getExtension(path: string): string {
  const baseName = path.toLowerCase().split('/').pop() ?? '';
  const dotIndex = baseName.lastIndexOf('.');
  return dotIndex === -1 ? '' : baseName.slice(dotIndex);
}

async function collectFiles(
  rootDir: string,
  currentDir: string,
  out: Array<{ path: string; contents: string }>
): Promise<void> {
  for (const entry of await readdir(currentDir)) {
    const fullPath = join(currentDir, entry);
    // Use lstat so symlinks are skipped (matching skills.sh).
    const info = await lstat(fullPath);
    if (info.isDirectory()) {
      if (!EXCLUDED_SEGMENTS.has(entry)) await collectFiles(rootDir, fullPath, out);
    } else if (info.isFile()) {
      const relativePath = relative(rootDir, fullPath).split('\\').join('/');
      if (BINARY_EXTENSIONS.has(getExtension(relativePath))) continue;
      out.push({ path: relativePath, contents: (await readFile(fullPath)).toString('utf8') });
    }
  }
}

export async function collectSkillsShFiles(
  dir: string
): Promise<Array<{ path: string; contents: string }>> {
  const files: Array<{ path: string; contents: string }> = [];
  await collectFiles(dir, dir, files);
  return files;
}

/** `skills-sh-tree-v2` hash (length-prefixed, code-unit sorted). Keep in sync with leaderboard lib/pack-tree-hash.ts. */
export function computeSkillsShTreeHash(files: Array<{ path: string; contents: string }>): string {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const hash = createHash('sha256').update(`skills-sh-tree-v2\n${sorted.length}\n`);
  for (const file of sorted) {
    const pathBytes = Buffer.from(file.path, 'utf8');
    const contentBytes = Buffer.from(file.contents, 'utf8');
    hash.update(`${pathBytes.length}\n`).update(pathBytes);
    hash.update(`${contentBytes.length}\n`).update(contentBytes);
  }
  return hash.digest('hex');
}

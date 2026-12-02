import { createHash } from 'crypto';
import { lstat, readdir, readFile, realpath } from 'fs/promises';
import { join, posix, relative, sep } from 'path';

/** The root path of the skills.sh Pack containing this URL. */
export function getSkillsShPackPath({ hostname, pathname }: URL): string | undefined {
  if (hostname !== 'skills.sh' && hostname !== 'www.skills.sh') return undefined;
  return pathname.match(/^\/p\/[^/]+/)?.[0];
}

/**
 * Repo-level config file that describes a repo's skills to skills.sh.
 * The CLI reads its optional `paths` field to find extra skill containers.
 */
export const SKILLS_SH_CONFIG_FILE = 'skills.sh.json';

/**
 * Parse the `paths` field of a skills.sh.json file into normalized,
 * repo-relative POSIX paths (e.g. "./tools/skills/" -> "tools/skills").
 *
 * Entries follow the same rules as plugin manifest paths: they must start
 * with './' and stay inside the repo. Entries pointing at the repo root are
 * dropped because the root is already searched. Invalid JSON, a missing
 * field, or invalid entries are ignored so discovery behaves as if the file
 * didn't exist.
 */
export function parseSkillsShPaths(content: string): string[] {
  let config: unknown;
  try {
    config = JSON.parse(content);
  } catch {
    return [];
  }

  if (typeof config !== 'object' || config === null || Array.isArray(config)) return [];
  const paths = (config as { paths?: unknown }).paths;
  if (!Array.isArray(paths)) return [];

  const result: string[] = [];
  for (const entry of paths) {
    if (typeof entry !== 'string' || !entry.startsWith('./')) continue;
    // Backslashes are not separators on POSIX, so reject them instead of
    // letting Windows treat "./a\\..\\.." as a traversal.
    if (entry.includes('\\')) continue;

    const normalized = posix.normalize(entry).replace(/\/+$/, '');
    if (normalized === '.' || normalized === '' || normalized === '..') continue;
    if (normalized.startsWith('../') || posix.isAbsolute(normalized)) continue;

    if (!result.includes(normalized)) result.push(normalized);
  }
  return result;
}

/**
 * Read skills.sh.json from `basePath` and return the absolute skill
 * container directories it declares. Returns [] when the file is missing
 * or invalid.
 */
export async function getSkillsShSearchDirs(basePath: string): Promise<string[]> {
  let content: string;
  try {
    const realBase = await realpath(basePath);
    const realConfig = await realpath(join(basePath, SKILLS_SH_CONFIG_FILE));
    const prefix = realBase.endsWith(sep) ? realBase : realBase + sep;
    if (realConfig !== realBase && !realConfig.startsWith(prefix)) return [];
    content = await readFile(realConfig, 'utf-8');
  } catch {
    return [];
  }
  return parseSkillsShPaths(content).map((path) => join(basePath, path));
}

// Mirrors how skills.sh reads a skill folder and hashes it for pack pins.
// Keep in sync with the leaderboard's lib/telemetry/github-tarball.ts (file
// filter) and lib/pack-tree-hash.ts (hash). A mismatch is safe: callers treat
// it as "not the pinned content" and fall back to the pack's copy.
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

function extname(path: string): string {
  const base = path.toLowerCase().split('/').pop() ?? '';
  const index = base.lastIndexOf('.');
  return index === -1 ? '' : base.slice(index);
}

async function collect(root: string, dir: string, out: Array<{ path: string; contents: string }>) {
  for (const entry of await readdir(dir)) {
    const full = join(dir, entry);
    // lstat: symlinks are skipped, as skills.sh only reads regular files.
    const info = await lstat(full);
    if (info.isDirectory()) {
      if (!EXCLUDED_SEGMENTS.has(entry)) await collect(root, full, out);
    } else if (info.isFile()) {
      const path = relative(root, full).split('\\').join('/');
      if (BINARY_EXTENSIONS.has(extname(path))) continue;
      out.push({ path, contents: (await readFile(full)).toString('utf8') });
    }
  }
}

/** The skill folder's files as skills.sh reads them (text only, no symlinks). */
export async function collectSkillsShFiles(
  dir: string
): Promise<Array<{ path: string; contents: string }>> {
  const files: Array<{ path: string; contents: string }> = [];
  await collect(dir, dir, files);
  return files;
}

/**
 * skills.sh unambiguous tree hash (`skills-sh-tree-v2`), which pack pointers
 * pin. Every path and body is length-prefixed and files sort by code unit, so
 * no two different trees share an input. Keep in sync with the leaderboard's
 * lib/pack-tree-hash.ts.
 */
export function computeSkillsShTreeHash(files: Array<{ path: string; contents: string }>): string {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const hash = createHash('sha256');
  hash.update(`skills-sh-tree-v2\n${sorted.length}\n`);
  for (const file of sorted) {
    const path = Buffer.from(file.path, 'utf8');
    const contents = Buffer.from(file.contents, 'utf8');
    hash.update(`${path.length}\n`);
    hash.update(path);
    hash.update(`${contents.length}\n`);
    hash.update(contents);
  }
  return hash.digest('hex');
}

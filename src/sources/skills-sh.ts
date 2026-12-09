import { createHash } from 'crypto';
import { lstat, readdir, readFile, realpath } from 'fs/promises';
import { join, posix, relative, sep } from 'path';

export const SKILLS_SH_CONFIG_FILE = 'skills.sh.json';
const BIN_EXT = new Set(
  '.png,.jpg,.jpeg,.gif,.webp,.ico,.pdf,.zip,.gz,.tgz,.mp4,.mov,.mp3,.wav,.woff,.woff2,.ttf,.otf,.wasm,.parquet,.arrow,.pickle,.pkl,.npy,.npz,.model,.onnx,.pt,.pth,.h5,.hdf5,.safetensors'.split(
    ','
  )
);
const SKIP_DIR = new Set('.git,node_modules,.next,dist,build,__pycache__,.venv,venv'.split(','));

export function getSkillsShPackPath({ hostname, pathname }: URL): string | undefined {
  return hostname === 'skills.sh' || hostname === 'www.skills.sh'
    ? pathname.match(/^\/p\/[^/]+/)?.[0]
    : undefined;
}

export function parseSkillsShPaths(content: string): string[] {
  let paths: unknown;
  try {
    const cfg = JSON.parse(content);
    paths =
      cfg && typeof cfg === 'object' && !Array.isArray(cfg)
        ? (cfg as { paths?: unknown }).paths
        : null;
  } catch {
    return [];
  }
  if (!Array.isArray(paths)) return [];
  const out: string[] = [];
  for (const e of paths) {
    if (typeof e !== 'string' || !e.startsWith('./') || e.includes('\\')) continue;
    const n = posix.normalize(e).replace(/\/+$/, '');
    if (!n || n === '.' || n === '..' || n.startsWith('../') || posix.isAbsolute(n)) continue;
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

export async function getSkillsShSearchDirs(basePath: string): Promise<string[]> {
  try {
    const [base, cfg] = await Promise.all([
      realpath(basePath),
      realpath(join(basePath, SKILLS_SH_CONFIG_FILE)),
    ]);
    const pfx = base.endsWith(sep) ? base : base + sep;
    if (cfg !== base && !cfg.startsWith(pfx)) return [];
    return parseSkillsShPaths(await readFile(cfg, 'utf-8')).map((p) => join(basePath, p));
  } catch {
    return [];
  }
}

async function collect(root: string, dir: string, out: Array<{ path: string; contents: string }>) {
  for (const entry of await readdir(dir)) {
    const full = join(dir, entry);
    const info = await lstat(full);
    if (info.isDirectory()) {
      if (!SKIP_DIR.has(entry)) await collect(root, full, out);
    } else if (info.isFile()) {
      const path = relative(root, full).split('\\').join('/');
      const base = path.toLowerCase().split('/').pop() ?? '';
      const dot = base.lastIndexOf('.');
      if (dot !== -1 && BIN_EXT.has(base.slice(dot))) continue;
      out.push({ path, contents: (await readFile(full)).toString('utf8') });
    }
  }
}

export async function collectSkillsShFiles(
  dir: string
): Promise<Array<{ path: string; contents: string }>> {
  const files: Array<{ path: string; contents: string }> = [];
  await collect(dir, dir, files);
  return files;
}

export function computeSkillsShTreeHash(files: Array<{ path: string; contents: string }>): string {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const hash = createHash('sha256').update(`skills-sh-tree-v2\n${sorted.length}\n`);
  for (const f of sorted) {
    for (const part of [Buffer.from(f.path, 'utf8'), Buffer.from(f.contents, 'utf8')])
      hash.update(`${part.length}\n`).update(part);
  }
  return hash.digest('hex');
}

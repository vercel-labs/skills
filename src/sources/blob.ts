import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { AGENT_PROJECT_SKILL_DIRS } from '../agents/definitions.ts';
import { parseFrontmatter } from '../skills/frontmatter.ts';
import { sanitizeMetadata } from '../skills/sanitize.ts';
import { getGitHubHost } from './github-host.ts';
import { GITHUB_FULL_NAME } from './parser.ts';
import type { Skill } from '../types.ts';
import { DEFAULT_SKILL_CONTAINER_DEPTH } from '../utils/constants.ts';
import { hashSkillFiles, isExcludedPath } from '../skills/hash.ts';
import { SKILLS_SH_CONFIG_FILE, parseSkillsShPaths } from './skills-sh.ts';
import { isInternalSkill } from '../skills/discovery.ts';

export interface SkillSnapshotFile {
  path: string;
  contents: string;
}
export interface SkillDownloadResponse {
  files: SkillSnapshotFile[];
  hash: string;
}
export interface BlobSkill extends Skill {
  files: SkillSnapshotFile[];
  executables: ReadonlySet<string>;
  snapshotHash: string;
  repoPath: string;
}
export interface TreeEntry {
  path: string;
  type: 'blob' | 'tree';
  sha: string;
  size?: number;
  mode?: string;
}
export interface RepoTree {
  sha: string;
  branch: string;
  tree: TreeEntry[];
}
export interface GitHubRepoInfo {
  private: boolean;
  fullName: string | null;
}
export interface BlobInstallResult {
  skills: BlobSkill[];
  tree: RepoTree;
  commit?: string;
}
export type BlobFallbackReason = 'rate-limited' | 'tree-unavailable';
export interface BlobFallback {
  reason: BlobFallbackReason;
}

const DOWNLOAD_BASE = process.env.SKILLS_DOWNLOAD_URL || 'https://skills.sh';
const TIMEOUT = 10_000;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '__pycache__']);
const PRIORITY_PREFIXES = [
  '',
  'skills/',
  'skills/.curated/',
  'skills/.experimental/',
  'skills/.system/',
  ...AGENT_PROJECT_SKILL_DIRS.map((d) => `${d}/`),
];

export const BLOB_ALLOWED_REPOS: Record<string, { downloadUrl: (slug: string) => string }> = {
  'zapier/connectors': {
    downloadUrl: (slug) =>
      `https://connectors-skills.zapier.com/download/${encodeURIComponent(slug)}/snapshot.json`,
  },
};

export const toSkillSlug = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');

let _rateLimited = false;
export function resetRepoTreeAuthState(): void {
  _rateLimited = false;
}

type ApiTarget<T> = [ep: string, parse: (d: unknown) => T | null];
const API_FAIL = { value: null, rateLimited: false, retry: false };

async function fetchOk(url: string, headers?: Record<string, string>) {
  try {
    return (await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT) })) ?? null;
  } catch {
    return null;
  }
}

async function fetchApi<T>(
  ep: string,
  token: string | null,
  parse: (d: unknown) => T | null,
  host: string
) {
  const base = host === 'github.com' ? 'https://api.github.com' : `https://${host}/api/v3`;
  const res = await fetchOk(`${base}/${ep}`, {
    Accept: 'application/vnd.github.v3+json',
    'User-Agent': 'skills-cli',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  });
  if (!res) return API_FAIL;
  if (res.ok) {
    try {
      return { value: parse(await res.json()), rateLimited: false, retry: false };
    } catch {
      return API_FAIL;
    }
  }
  return {
    value: null,
    rateLimited: res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0',
    retry: res.status === 401 || res.status === 404,
  };
}

async function fetchWithAuth<T>(
  targets: ApiTarget<T>[],
  host: string,
  getToken?: () => string | null
) {
  const token = getToken?.();
  if (token) {
    for (const [ep, parse] of targets) {
      const r = await fetchApi(ep, token, parse, host);
      if (r.value) return r.value;
    }
  }
  const opts = {
    encoding: 'utf8' as const,
    timeout: TIMEOUT,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, GH_PROMPT_DISABLED: '1' },
  };
  for (const [ep, parse] of targets) {
    try {
      const out = await new Promise<string>((res, rej) =>
        execFile('gh', ['api', ep, '--method', 'GET', '--hostname', host], opts, (e, s) =>
          e ? rej(e) : res(s)
        )
      );
      const v = parse(JSON.parse(out));
      if (v) return v;
    } catch {}
  }
  return null;
}

async function fetchRepoApi<T>(
  ownerRepo: string,
  targets: ApiTarget<T>[],
  host: string,
  getToken?: () => string | null
): Promise<T | null> {
  if (!GITHUB_FULL_NAME.test(ownerRepo)) return null;
  if (_rateLimited) return fetchWithAuth(targets, host, getToken);
  for (const [ep, parse] of targets) {
    const r = await fetchApi(ep, null, parse, host);
    if (r.value) return r.value;
    if (r.rateLimited) _rateLimited = true;
    if (r.rateLimited || r.retry) return fetchWithAuth(targets, host, getToken);
  }
  return null;
}

export function fetchRepoInfo(
  ownerRepo: string,
  getToken?: () => string | null
): Promise<GitHubRepoInfo | null> {
  const parse = (d: unknown): GitHubRepoInfo | null => {
    if (!d || typeof d !== 'object') return null;
    const { private: p, full_name: fn } = d as { private?: unknown; full_name?: unknown };
    return {
      private: p === true,
      fullName: typeof fn === 'string' && GITHUB_FULL_NAME.test(fn) ? fn : null,
    };
  };
  return fetchRepoApi(ownerRepo, [[`repos/${ownerRepo}`, parse]], 'github.com', getToken);
}

export function fetchRepoTree(
  ownerRepo: string,
  ref?: string,
  getToken?: () => string | null,
  host: string = getGitHubHost()
): Promise<RepoTree | null> {
  const targets: ApiTarget<RepoTree>[] = (ref ? [ref] : ['HEAD', 'main', 'master']).map(
    (branch) => [
      `repos/${ownerRepo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
      (d) => {
        const { sha, tree } = (d ?? {}) as { sha?: unknown; tree?: unknown };
        return typeof sha === 'string' && Array.isArray(tree)
          ? { sha, branch, tree: tree as TreeEntry[] }
          : null;
      },
    ]
  );
  return fetchRepoApi(ownerRepo, targets, host, getToken);
}

export function fetchTreeCommit(
  ownerRepo: string,
  tree: RepoTree,
  getToken?: () => string | null,
  host: string = getGitHubHost()
): Promise<string | null> {
  const q = tree.branch === 'HEAD' ? '' : `&sha=${encodeURIComponent(tree.branch)}`;
  const parse = (d: unknown): string | null => {
    const top = (Array.isArray(d) ? d[0] : null) as {
      sha?: unknown;
      commit?: { tree?: { sha?: unknown } };
    } | null;
    const sha = top?.sha;
    if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/i.test(sha)) return null;
    return sha === tree.sha || top?.commit?.tree?.sha === tree.sha ? sha.toLowerCase() : null;
  };
  return fetchRepoApi(
    ownerRepo,
    [[`repos/${ownerRepo}/commits?per_page=1${q}`, parse]],
    host,
    getToken
  );
}

export function getSkillFolderHashFromTree(tree: RepoTree, skillPath: string): string | null {
  const folder = skillPath
    .replace(/\\/g, '/')
    .replace(/\/?skill\.md$/i, '')
    .replace(/\/$/, '');
  return folder
    ? (tree.tree.find((e) => e.type === 'tree' && e.path === folder)?.sha ?? null)
    : tree.sha;
}

export function findSkillMdPaths(
  tree: RepoTree,
  subpath?: string,
  extraContainers: string[] = []
): string[] {
  const pfx = subpath ? (subpath.endsWith('/') ? subpath : `${subpath}/`) : '';
  const filtered = tree.tree
    .filter((e) => e.type === 'blob' && e.path.split('/').at(-1)!.toLowerCase() === 'skill.md')
    .map((e) => e.path)
    .filter((p) => !pfx || p.startsWith(pfx) || p === `${pfx}SKILL.md`);
  if (!filtered.length) return [];

  const found = new Set<string>();
  const lower = new Set(filtered.map((p) => p.toLowerCase()));
  const extras = new Set(
    extraContainers.map((d) => `${d}/`).filter((p) => !PRIORITY_PREFIXES.includes(p))
  );

  for (const pp of [...PRIORITY_PREFIXES, ...extras]) {
    const full = pfx + pp;
    for (const md of filtered) {
      if (!md.startsWith(full)) continue;
      const parts = md.slice(full.length).split('/');
      if (parts.length === 1 ? !extras.has(pp) : parts.length === 2) found.add(md);
      else if (pp && parts.length >= 3 && parts.length <= DEFAULT_SKILL_CONTAINER_DEPTH + 1) {
        const dirs = parts.slice(0, -1);
        const hasAnc = dirs
          .slice(0, -1)
          .some((_, i) =>
            lower.has(`${full}${dirs.slice(0, i + 1).join('/')}/skill.md`.toLowerCase())
          );
        if (dirs.every((d) => !SKIP_DIRS.has(d)) && !hasAnc) found.add(md);
      }
    }
  }
  return found.size ? [...found] : filtered.filter((p) => p.split('/').length <= 6);
}

const fetchRaw = async (repo: string, branch: string, file: string) => {
  const r = await fetchOk(`https://raw.githubusercontent.com/${repo}/${branch}/${file}`);
  return r?.ok ? r.text().catch(() => null) : null;
};

const fetchDownload = async (src: string, slug: string): Promise<SkillDownloadResponse | null> => {
  const [owner, repo] = src.split('/');
  const url =
    BLOB_ALLOWED_REPOS[src.toLowerCase()]?.downloadUrl(slug) ??
    `${DOWNLOAD_BASE}/api/download/${encodeURIComponent(owner!)}/${encodeURIComponent(repo!)}/${encodeURIComponent(slug)}`;
  const r = await fetchOk(url);
  return r?.ok ? ((await r.json().catch(() => null)) as SkillDownloadResponse | null) : null;
};

const skillFolder = (p: string) => (p.toLowerCase() === 'skill.md' ? '' : p.slice(0, -9));

function hasCurrentSnapshot(tree: RepoTree, mdPath: string, files: SkillSnapshotFile[]): boolean {
  const folder = skillFolder(mdPath);
  const pfx = folder ? `${folder}/` : '';
  const blobs = new Map(
    tree.tree
      .filter((e) => e.type === 'blob' && e.path.startsWith(pfx))
      .map((e) => [e.path.slice(pfx.length), e.sha])
  );
  const req = folder ? [...blobs.keys()].filter((p) => !isExcludedPath(p)) : [mdPath];
  const have = new Set(files.map((f) => f.path));
  return (
    req.every((p) => have.has(p)) &&
    files.every((f) => {
      const hdr = `blob ${Buffer.byteLength(f.contents, 'utf8')}\0`;
      return (
        blobs.get(f.path) ===
        createHash('sha1').update(hdr).update(f.contents, 'utf8').digest('hex')
      );
    })
  );
}

export async function tryBlobInstall(
  ownerRepo: string,
  options: {
    subpath?: string;
    skillFilter?: string;
    ref?: string;
    getToken?: () => string | null;
    includeInternal?: boolean;
    onFallback?: (fallback: BlobFallback) => void;
  } = {}
): Promise<BlobInstallResult | null> {
  if (options.ref !== undefined || !GITHUB_FULL_NAME.test(ownerRepo)) return null;
  const tree = await fetchRepoTree(ownerRepo, options.ref, options.getToken, 'github.com');
  if (!tree) {
    options.onFallback?.({ reason: _rateLimited ? 'rate-limited' : 'tree-unavailable' });
    return null;
  }

  const cfgPath = `${options.subpath ? `${options.subpath.replace(/\/+$/, '')}/` : ''}${SKILLS_SH_CONFIG_FILE}`;
  const cfg = tree.tree.some((e) => e.type === 'blob' && e.path === cfgPath)
    ? await fetchRaw(ownerRepo, tree.branch, cfgPath)
    : null;
  let mdPaths = findSkillMdPaths(tree, options.subpath, cfg ? parseSkillsShPaths(cfg) : []);
  if (!mdPaths.length) return null;

  const filterSlug = options.skillFilter ? toSkillSlug(options.skillFilter) : null;
  if (filterSlug) {
    const byDir = mdPaths.filter((p) => {
      const segs = p.split('/');
      return segs.length >= 2 && toSkillSlug(segs[segs.length - 2]!) === filterSlug;
    });
    if (byDir.length) mdPaths = byDir;
  }

  const parsed = (
    await Promise.all(
      mdPaths.map(async (p) => [p, await fetchRaw(ownerRepo, tree.branch, p)] as const)
    )
  ).flatMap(([mdPath, content]) => {
    if (!content) return [];
    const { data } = parseFrontmatter(content);
    if (
      typeof data.name !== 'string' ||
      !data.name ||
      typeof data.description !== 'string' ||
      !data.description
    )
      return [];
    if (isInternalSkill(data.metadata) && !options.includeInternal) return [];
    const name = sanitizeMetadata(data.name);
    return [
      {
        mdPath,
        name,
        description: sanitizeMetadata(data.description),
        content,
        slug: toSkillSlug(name),
        metadata: data.metadata as Record<string, unknown> | undefined,
      },
    ];
  });
  if (!parsed.length) return null;

  const byName = filterSlug ? parsed.filter((s) => s.slug === filterSlug) : [];
  const src = ownerRepo.toLowerCase();
  const dls = await Promise.all(
    (byName.length ? byName : parsed).map(
      async (s) => [s, await fetchDownload(src, s.slug)] as const
    )
  );
  if (dls.some(([, dl]) => !dl)) return null;

  const skills: BlobSkill[] = dls.map(([s, dl]) => {
    const folder = skillFolder(s.mdPath);
    const files = folder ? dl!.files : dl!.files.filter((f) => f.path.toLowerCase() === 'skill.md');
    const pfx = folder ? `${folder}/` : '';
    const executables = new Set(
      tree.tree
        .filter((e) => e.mode === '100755' && e.path.startsWith(pfx))
        .map((e) => e.path.slice(pfx.length))
    );
    return {
      name: s.name,
      description: s.description,
      path: '',
      rawContent: s.content,
      metadata: s.metadata,
      files,
      executables,
      snapshotHash: hashSkillFiles(
        files
          .filter((f) => !isExcludedPath(f.path))
          .map((f) => ({ path: f.path, content: f.contents }))
      ),
      repoPath: s.mdPath,
    };
  });

  if (!skills.every((s) => hasCurrentSnapshot(tree, s.repoPath, s.files))) return null;
  const commit = await fetchTreeCommit(ownerRepo, tree, options.getToken, 'github.com');
  return { skills, tree, ...(commit && { commit }) };
}

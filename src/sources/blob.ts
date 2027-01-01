/** Fast skill install via GitHub Trees API + raw.githubusercontent.com frontmatter + skills.sh blob snapshots. */

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { AGENT_PROJECT_SKILL_DIRS } from '../agents/definitions.ts';
import { parseFrontmatter } from '../skills/frontmatter.ts';
import { parseFrontmatterAsync } from '../skills/frontmatter-fast.ts';
import { sanitizeMetadata } from '../skills/sanitize.ts';
import { getGitHubHost } from './github-host.ts';
import { GITHUB_FULL_NAME } from './parser.ts';
import type { Skill } from '../types.ts';
import { httpConcurrency, mapConcurrent } from '../utils/concurrency.ts';
import { DEFAULT_SKILL_CONTAINER_DEPTH } from '../utils/constants.ts';
import { hashSkillFiles, isExcludedPath } from '../skills/hash.ts';
import { SKILLS_SH_CONFIG_FILE, parseSkillsShPaths } from './skills-sh.ts';
import { CONTAINER_SKIP_DIRS, FALLBACK_SKIP_DIRS, isInternalSkill } from '../skills/discovery.ts';

export interface SkillSnapshotFile {
  path: string;
  contents: string;
}

export interface SkillDownloadResponse {
  files: SkillSnapshotFile[];
  hash: string; // skillsComputedHash
}

export interface BlobSkill extends Skill {
  files: SkillSnapshotFile[];
  /** Executable snapshot paths (Git mode 100755). */
  executables: ReadonlySet<string>;
  snapshotHash: string;
  repoPath: string;
}

export interface TreeEntry {
  path: string;
  type: 'blob' | 'tree';
  sha: string;
  size?: number;
  /** Git mode from Trees API (e.g. `120000` for symlinks). */
  mode?: string;
}

export interface RepoTree {
  sha: string;
  branch: string;
  tree: TreeEntry[];
}

export interface GitHubRepoInfo {
  private: boolean | null;
  /** Canonical `owner/repo` after renames. */
  fullName: string | null;
}

export interface BlobInstallResult {
  skills: BlobSkill[];
  tree: RepoTree;
  /** Commit SHA verified against the snapshot tree, when available. */
  commit?: string;
}

export type BlobFallbackReason = 'rate-limited' | 'tree-unavailable';

export interface BlobFallback {
  reason: BlobFallbackReason;
}

const DOWNLOAD_BASE_URL = process.env.SKILLS_DOWNLOAD_URL || 'https://skills.sh';
const FETCH_TIMEOUT_MS = 10_000;
const GH_API_MAX_BUFFER = 16 * 1024 * 1024;

const PRIORITY_PREFIXES = [
  '',
  'skills/',
  'skills/.curated/',
  'skills/.experimental/',
  'skills/.system/',
  ...AGENT_PROJECT_SKILL_DIRS.map((dir) => `${dir}/`),
];

// Self-hosted blob fast-path repos.
export const BLOB_ALLOWED_REPOS: Record<string, { downloadUrl: (slug: string) => string }> = {
  'zapier/connectors': {
    downloadUrl: (slug) =>
      `https://connectors-skills.zapier.com/download/${encodeURIComponent(slug)}/snapshot.json`,
  },
};

/** URL-safe skill slug; must match server-side `toSkillSlug()`. */
export function toSkillSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/** Process memos: skip unauth API after IP rate limit, and stop spawning `gh` after ENOENT. */
let _rateLimitedThisSession = false;
let _ghCliUnavailable = false;

/** For tests only. */
export function resetRepoTreeAuthState(): void {
  _rateLimitedThisSession = false;
  _ghCliUnavailable = false;
}

type ApiParser<T> = (data: unknown) => T | null;
type ApiTarget<T> = [endpoint: string, parse: ApiParser<T>];

interface ApiFetchResult<T> {
  value: T | null;
  rateLimited: boolean;
  authRetryable: boolean;
}

const API_FETCH_FAILED: ApiFetchResult<never> = {
  value: null,
  rateLimited: false,
  authRetryable: false,
};

async function fetchWithTimeout(
  url: string,
  headers?: Record<string, string>
): Promise<Response | null> {
  try {
    return (await fetch(url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })) ?? null;
  } catch {
    return null;
  }
}

async function fetchGitHubApi<T>(
  endpoint: string,
  token: string | null,
  parse: ApiParser<T>,
  githubHost: string
): Promise<ApiFetchResult<T>> {
  const apiBase =
    githubHost === 'github.com' ? 'https://api.github.com' : `https://${githubHost}/api/v3`;
  const response = await fetchWithTimeout(`${apiBase}/${endpoint}`, {
    Accept: 'application/vnd.github.v3+json',
    'User-Agent': 'skills-cli',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  });
  if (!response) return API_FETCH_FAILED;

  if (response.ok) {
    try {
      return { value: parse(await response.json()), rateLimited: false, authRetryable: false };
    } catch {
      return API_FETCH_FAILED;
    }
  }

  // Rate limit is 403 + X-RateLimit-Remaining: 0 (bare 403 is permission denied).
  const rateLimited =
    response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0';
  // Private repos return 401/404 unauthenticated; retry with auth (#1318).
  const authRetryable = response.status === 401 || response.status === 404;
  return { value: null, rateLimited, authRetryable };
}

async function fetchGitHubApiViaGhCli<T>(targets: ApiTarget<T>[], host: string): Promise<T | null> {
  if (_ghCliUnavailable) return null;
  const execOptions = {
    encoding: 'utf8' as const,
    timeout: FETCH_TIMEOUT_MS,
    maxBuffer: GH_API_MAX_BUFFER,
    windowsHide: true,
    env: { ...process.env, GH_PROMPT_DISABLED: '1' },
  };
  for (const [endpoint, parse] of targets) {
    try {
      const stdout = await new Promise<string>((resolve, reject) => {
        execFile(
          'gh',
          ['api', endpoint, '--method', 'GET', '--hostname', host],
          execOptions,
          (error, output) => {
            if (error) reject(error);
            else resolve(output);
          }
        );
      });
      const value = parse(JSON.parse(stdout));
      if (value !== null) return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        _ghCliUnavailable = true;
        return null;
      }
    }
  }
  return null;
}

async function fetchGitHubApiWithAvailableAuth<T>(
  targets: ApiTarget<T>[],
  host: string,
  getToken?: () => string | null
): Promise<T | null> {
  const token = getToken?.();
  if (token) {
    for (const [endpoint, parse] of targets) {
      const result = await fetchGitHubApi(endpoint, token, parse, host);
      if (result.value !== null) return result.value;
    }
  }

  return fetchGitHubApiViaGhCli(targets, host);
}

/** GET first responding endpoint: unauth first, then token or `gh api` on rate-limit 403 or private-repo 401/404 (#523, #1318). */
async function fetchFirstGitHubApi<T>(
  ownerRepo: string,
  targets: ApiTarget<T>[],
  host: string,
  getToken?: () => string | null,
  unanswered: T | null = null
): Promise<T | null> {
  if (!GITHUB_FULL_NAME.test(ownerRepo)) return null;

  if (_rateLimitedThisSession) {
    return (await fetchGitHubApiWithAvailableAuth(targets, host, getToken)) ?? unanswered;
  }

  for (const [endpoint, parse] of targets) {
    const result = await fetchGitHubApi(endpoint, null, parse, host);
    if (result.value) return result.value;
    if (result.rateLimited) {
      // Memoize IP-level rate limit (do not set on per-repo 404).
      _rateLimitedThisSession = true;
      return (await fetchGitHubApiWithAvailableAuth(targets, host, getToken)) ?? unanswered;
    }
    if (result.authRetryable) {
      return fetchGitHubApiWithAvailableAuth(targets, host, getToken);
    }
  }
  return unanswered;
}

export function fetchRepoInfo(
  ownerRepo: string,
  getToken?: () => string | null
): Promise<GitHubRepoInfo | null> {
  const parseRepoInfo = (data: unknown): GitHubRepoInfo | null => {
    if (!data || typeof data !== 'object') return null;
    const { private: isPrivate, full_name: fullName } = data as {
      private?: unknown;
      full_name?: unknown;
    };
    return {
      private: isPrivate === true,
      fullName: typeof fullName === 'string' && GITHUB_FULL_NAME.test(fullName) ? fullName : null,
    };
  };
  return fetchFirstGitHubApi(
    ownerRepo,
    [[`repos/${ownerRepo}`, parseRepoInfo]],
    'github.com',
    getToken,
    { private: null, fullName: null }
  );
}

export function parseRepoTree(data: unknown, branch: string): RepoTree | 'truncated' | null {
  const { sha, tree, truncated } = (data ?? {}) as Partial<RepoTree> & { truncated?: boolean };
  // A truncated response confirms the branch exists. Do not try another branch.
  if (truncated) return 'truncated';
  return typeof sha === 'string' && Array.isArray(tree) ? { sha, branch, tree } : null;
}

/** Fetch recursive GitHub repo tree, trying ref -> HEAD -> main -> master. */
export async function fetchRepoTree(
  ownerRepo: string,
  ref?: string,
  getToken?: () => string | null,
  host: string = getGitHubHost()
): Promise<RepoTree | null> {
  const branches = ref ? [ref] : ['HEAD', 'main', 'master'];
  const targets: ApiTarget<RepoTree | 'truncated'>[] = branches.map((branch) => [
    `repos/${ownerRepo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    (data) => parseRepoTree(data, branch),
  ]);
  const result = await fetchFirstGitHubApi(ownerRepo, targets, host, getToken);
  return result === 'truncated' ? null : result;
}

export function fetchCommitVerification(
  ownerRepo: string,
  sha: string,
  host: string,
  getToken: () => string | null
) {
  const parse = (data: unknown) => {
    const result = data as {
      sha?: unknown;
      verification?: { verified?: unknown; verified_at?: unknown };
    } | null;
    const record = result?.verification;
    if (result?.sha !== sha || typeof record?.verified !== 'boolean') return null;
    return {
      verified: record.verified,
      time: typeof record.verified_at === 'string' ? Date.parse(record.verified_at) : NaN,
    };
  };
  return fetchFirstGitHubApi(
    ownerRepo,
    [[`repos/${ownerRepo}/git/commits/${sha}`, parse]],
    host,
    getToken
  );
}

/** Tip commit of `tree.branch` if it still matches `tree.sha`, else `null`. */
export function fetchTreeCommit(
  ownerRepo: string,
  tree: RepoTree,
  getToken?: () => string | null,
  host: string = getGitHubHost()
): Promise<string | null> {
  // List endpoint omits per-file stats (lighter than `commits/<ref>`).
  const branchQuery = tree.branch === 'HEAD' ? '' : `&sha=${encodeURIComponent(tree.branch)}`;
  const parseCommit = (data: unknown): string | null => {
    const latest = (Array.isArray(data) ? data[0] : null) as {
      sha?: unknown;
      commit?: { tree?: { sha?: unknown } };
    } | null;
    const sha = latest?.sha;
    if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/i.test(sha)) return null;
    // Trees API returns the commit SHA (not root tree SHA) for branch lookups.
    const matchesTree = sha === tree.sha || latest?.commit?.tree?.sha === tree.sha;
    return matchesTree ? sha.toLowerCase() : null;
  };
  return fetchFirstGitHubApi(
    ownerRepo,
    [[`repos/${ownerRepo}/commits?per_page=1${branchQuery}`, parseCommit]],
    host,
    getToken
  );
}

/** Frontmatter fields of a SKILL.md read from a repo tree. */
export interface TreeSkillFrontmatter {
  name: string;
  metadata: unknown;
}

/** A candidate SKILL.md entry from a fetched GitHub repo tree. */
export interface TreeSkillCandidate {
  path: string;
  blobSha: string;
}

export interface FetchTreeSkillFrontmattersOptions {
  getToken?: () => string | null;
  host?: string;
  concurrency?: number;
  maxApiFallbacks?: number;
}

/** Tight cap on REST `git/blobs/{sha}` fallback reads for private repos and GHE hosts. */
export const MAX_TREE_SKILL_API_FALLBACKS = 8;

const GIT_BLOB_SHA_RE = /^[0-9a-f]{40}$/i;

function encodeGitHubRef(ref: string): string {
  return ref.split('/').map(encodeURIComponent).join('/');
}

function encodeGitHubPath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

function parseBlobContent(data: unknown): string | null {
  const { content, encoding } = (data ?? {}) as { content?: unknown; encoding?: unknown };
  if (typeof content !== 'string') return null;
  return encoding === 'base64' ? Buffer.from(content, 'base64').toString('utf8') : content;
}

async function parseTreeSkillFrontmatter(content: string): Promise<TreeSkillFrontmatter | null> {
  try {
    const { data } = await parseFrontmatterAsync(content);
    if (typeof data.name !== 'string' || typeof data.description !== 'string') return null;
    const name = sanitizeMetadata(data.name);
    const description = sanitizeMetadata(data.description);
    if (!name || !description) return null;
    return { name, metadata: data.metadata };
  } catch {
    return null;
  }
}

function fetchBlobContent(
  ownerRepo: string,
  blobSha: string,
  getToken?: () => string | null,
  host: string = getGitHubHost()
): Promise<string | null> {
  return fetchFirstGitHubApi(
    ownerRepo,
    [[`repos/${ownerRepo}/git/blobs/${blobSha}`, parseBlobContent]],
    host,
    getToken
  );
}

/**
 * Read one file of a fetched tree at the same commit: anonymously from
 * raw.githubusercontent.com when its Git blob SHA matches, else from the blob API.
 */
export async function fetchTreeFile(
  ownerRepo: string,
  branch: string,
  { path, blobSha }: { path: string; blobSha: string },
  getToken?: () => string | null,
  host: string = getGitHubHost()
): Promise<string | null> {
  if (!GIT_BLOB_SHA_RE.test(blobSha)) return null;
  const raw = host === 'github.com' ? await fetchRawContent(ownerRepo, branch, path) : null;
  if (raw !== null && gitBlobSha(raw) === blobSha.toLowerCase()) return raw;
  return fetchBlobContent(ownerRepo, blobSha, getToken, host);
}

/**
 * Read a SKILL.md's frontmatter by its blob SHA from a fetched tree, so it is the
 * file at the same commit as the tree. Uses the same lazy authentication as
 * fetchRepoTree. Null when the blob cannot be read or is not a valid skill.
 */
export async function fetchTreeSkillFrontmatter(
  ownerRepo: string,
  blobSha: string,
  getToken?: () => string | null,
  host: string = getGitHubHost()
): Promise<TreeSkillFrontmatter | null> {
  if (!GIT_BLOB_SHA_RE.test(blobSha)) return null;
  const content = await fetchBlobContent(ownerRepo, blobSha, getToken, host);
  if (content === null) return null;
  return parseTreeSkillFrontmatter(content);
}

type RawFrontmatterOutcome =
  | { status: 'ok'; frontmatter: TreeSkillFrontmatter | null }
  | { status: 'stale' }
  | { status: 'unavailable' };

async function fetchRawTreeSkillCandidate(
  ownerRepo: string,
  branch: string,
  skillPath: string,
  blobSha: string
): Promise<RawFrontmatterOutcome> {
  // Always anonymous: never send Authorization / GITHUB_TOKEN / GH_TOKEN to raw.githubusercontent.com.
  const content = await fetchRawContent(ownerRepo, branch, skillPath);
  if (content === null) return { status: 'unavailable' };
  if (gitBlobSha(content) !== blobSha.toLowerCase()) return { status: 'stale' };
  return { status: 'ok', frontmatter: await parseTreeSkillFrontmatter(content) };
}

type BlobApiAuthMode = 'unauth' | 'token' | 'gh';

async function probeBlobApi(
  ownerRepo: string,
  blobSha: string,
  host: string,
  getToken?: () => string | null
): Promise<{ content: string; mode: BlobApiAuthMode; token: string | null } | null> {
  const endpoint = `repos/${ownerRepo}/git/blobs/${blobSha}`;

  const tryAuth = async (): Promise<{
    content: string;
    mode: BlobApiAuthMode;
    token: string | null;
  } | null> => {
    const token = getToken?.() ?? null;
    if (token) {
      const authed = await fetchGitHubApi(endpoint, token, parseBlobContent, host);
      if (authed.value !== null) return { content: authed.value, mode: 'token', token };
      if (authed.rateLimited) return null;
    }
    const viaGh = await fetchGitHubApiViaGhCli([[endpoint, parseBlobContent]], host);
    return viaGh !== null ? { content: viaGh, mode: 'gh', token: null } : null;
  };

  if (_rateLimitedThisSession) {
    return tryAuth();
  }

  const unauth = await fetchGitHubApi(endpoint, null, parseBlobContent, host);
  if (unauth.value !== null) {
    return { content: unauth.value, mode: 'unauth', token: null };
  }
  if (unauth.rateLimited) {
    _rateLimitedThisSession = true;
    return tryAuth();
  }
  if (unauth.authRetryable) {
    return tryAuth();
  }
  return null;
}

/**
 * Read frontmatter for pending SKILL.md candidates from a fetched GitHub repo tree.
 *
 * On `github.com`, probes `raw.githubusercontent.com` anonymously first (zero REST API quota,
 * verifying `gitBlobSha(content) === blobSha`). Only when anonymous raw fetch fails (e.g. a
 * private repo) or on a non-`github.com` GHE host does it fall back to `git/blobs/{sha}`
 * under a tight cap, stopping immediately on rate-limit or auth failure.
 */
export async function fetchTreeSkillFrontmatters(
  ownerRepo: string,
  branch: string,
  candidates: readonly TreeSkillCandidate[],
  options: FetchTreeSkillFrontmattersOptions = {}
): Promise<Array<TreeSkillFrontmatter | null>> {
  const results: Array<TreeSkillFrontmatter | null> = candidates.map(() => null);
  if (!GITHUB_FULL_NAME.test(ownerRepo) || candidates.length === 0) return results;

  const valid = candidates
    .map((candidate, index) => ({ ...candidate, index }))
    .filter(({ blobSha }) => GIT_BLOB_SHA_RE.test(blobSha));
  if (valid.length === 0) return results;

  const host = options.host ?? getGitHubHost();
  const concurrency = options.concurrency ?? httpConcurrency();
  const maxApiFallbacks = options.maxApiFallbacks ?? MAX_TREE_SKILL_API_FALLBACKS;

  if (host === 'github.com') {
    const first = valid[0]!;
    const firstRaw = await fetchRawTreeSkillCandidate(ownerRepo, branch, first.path, first.blobSha);
    if (firstRaw.status !== 'unavailable') {
      results[first.index] = firstRaw.status === 'ok' ? firstRaw.frontmatter : null;
      const rest = valid.slice(1);
      if (rest.length > 0) {
        const restOutcomes = await mapConcurrent(
          rest,
          (candidate) =>
            fetchRawTreeSkillCandidate(ownerRepo, branch, candidate.path, candidate.blobSha),
          concurrency
        );
        for (let i = 0; i < rest.length; i++) {
          const outcome = restOutcomes[i]!;
          results[rest[i]!.index] = outcome.status === 'ok' ? outcome.frontmatter : null;
        }
      }
      return results;
    }
  }

  // Private repo on github.com (anonymous raw 404) or non-github.com GHE host:
  // fall back to git/blobs/{sha} under a tight cap and stop on auth/rate-limit failures.
  const apiCandidates = valid.slice(0, Math.max(0, maxApiFallbacks));
  if (apiCandidates.length === 0) return results;

  const first = apiCandidates[0]!;
  const probe = await probeBlobApi(ownerRepo, first.blobSha, host, options.getToken);
  if (!probe) return results;

  results[first.index] = await parseTreeSkillFrontmatter(probe.content);
  const rest = apiCandidates.slice(1);
  if (rest.length === 0) return results;

  if (probe.mode === 'gh') {
    for (const candidate of rest) {
      const endpoint = `repos/${ownerRepo}/git/blobs/${candidate.blobSha}`;
      const content = await fetchGitHubApiViaGhCli([[endpoint, parseBlobContent]], host);
      if (content === null) break;
      results[candidate.index] = await parseTreeSkillFrontmatter(content);
    }
    return results;
  }

  let stopped = false;
  await mapConcurrent(
    rest,
    async (candidate) => {
      if (stopped) return;
      const endpoint = `repos/${ownerRepo}/git/blobs/${candidate.blobSha}`;
      const result = await fetchGitHubApi(
        endpoint,
        probe.mode === 'token' ? probe.token : null,
        parseBlobContent,
        host
      );
      if (result.value !== null) {
        results[candidate.index] = await parseTreeSkillFrontmatter(result.value);
        return;
      }
      if (result.rateLimited) {
        if (probe.mode === 'unauth') _rateLimitedThisSession = true;
        stopped = true;
      } else if (result.authRetryable) {
        stopped = true;
      }
    },
    concurrency
  );
  return results;
}

export function getSkillFolderHashFromTree(tree: RepoTree, skillPath: string): string | null {
  const folderPath = skillPath
    .replace(/\\/g, '/')
    .replace(/\/?skill\.md$/i, '')
    .replace(/\/$/, '');
  if (!folderPath) return tree.sha;

  const exact = tree.tree.find((entry) => entry.type === 'tree' && entry.path === folderPath);
  if (exact) return exact.sha;

  // Fall back to a unique case-insensitive match for older lock paths with wrong casing.
  const lowerFolderPath = folderPath.toLowerCase();
  const matches = tree.tree.filter(
    (entry) => entry.type === 'tree' && entry.path.toLowerCase() === lowerFolderPath
  );
  return matches.length === 1 ? matches[0]!.sha : null;
}

/** Find SKILL.md paths in a repo tree mirroring `discoverSkills()` priority and `skills.sh.json` containers. */
export function findSkillMdPaths(
  tree: RepoTree,
  subpath?: string,
  extraContainers: string[] = []
): string[] {
  const subpathPrefix = subpath ? (subpath.endsWith('/') ? subpath : `${subpath}/`) : '';
  const filteredPaths = tree.tree
    .filter(
      (entry) => entry.type === 'blob' && entry.path.split('/').at(-1)!.toLowerCase() === 'skill.md'
    )
    .map((entry) => entry.path)
    .filter(
      (path) =>
        !subpathPrefix || path.startsWith(subpathPrefix) || path === `${subpathPrefix}SKILL.md`
    );
  if (filteredPaths.length === 0) return [];

  const found = new Set<string>();
  const skillFolders = new Set(filteredPaths.map(getSkillFolderPath));
  const extraPrefixes = new Set(
    extraContainers.map((dir) => `${dir}/`).filter((prefix) => !PRIORITY_PREFIXES.includes(prefix))
  );
  // Treat a `skills` subpath as a container unless it contains `skills/`, matching `discoverSkills()`.
  const subpathIsContainer =
    (subpathPrefix === 'skills/' || subpathPrefix.endsWith('/skills/')) &&
    !tree.tree.some((entry) => entry.path.startsWith(`${subpathPrefix}skills/`));

  for (const priorityPrefix of [...PRIORITY_PREFIXES, ...extraPrefixes]) {
    const fullPrefix = subpathPrefix + priorityPrefix;
    const isContainer = priorityPrefix !== '' || subpathIsContainer;
    const isExtraContainer = extraPrefixes.has(priorityPrefix);

    for (const skillMdPath of filteredPaths) {
      if (!skillMdPath.startsWith(fullPrefix)) continue;
      const parts = skillMdPath.slice(fullPrefix.length).split('/');

      if (parts.length === 1) {
        if (!isExtraContainer) found.add(skillMdPath);
      } else if (parts.length === 2) {
        found.add(skillMdPath);
      } else if (
        isContainer &&
        parts.length >= 3 &&
        parts.length <= DEFAULT_SKILL_CONTAINER_DEPTH + 1
      ) {
        // Skip catalog entries shadowed by an ancestor SKILL.md or inside ignored dirs.
        const skillDirs = parts.slice(0, -1);
        const hasAncestorSkill = skillDirs.slice(0, -1).some((_, index) => {
          const ancestorPath = skillDirs.slice(0, index + 1).join('/');
          return skillFolders.has(fullPrefix + ancestorPath);
        });
        if (skillDirs.every((dir) => !CONTAINER_SKIP_DIRS.has(dir)) && !hasAncestorSkill) {
          found.add(skillMdPath);
        }
      }
    }
  }

  if (found.size > 0) return [...found];
  // Match the on-disk fallback walk from the selected directory.
  return filteredPaths.filter((path) => {
    const parts = path.slice(subpathPrefix.length).split('/');
    return parts.length <= 6 && !parts.some((part) => FALLBACK_SKIP_DIRS.has(part));
  });
}

async function fetchRawContent(
  ownerRepo: string,
  branch: string,
  filePath: string
): Promise<string | null> {
  if (!GITHUB_FULL_NAME.test(ownerRepo)) return null;
  const response = await fetchWithTimeout(
    `https://raw.githubusercontent.com/${ownerRepo}/${encodeGitHubRef(branch)}/${encodeGitHubPath(filePath)}`
  );
  return response?.ok ? response.text().catch(() => null) : null;
}

async function fetchSkillDownload(
  source: string,
  slug: string
): Promise<SkillDownloadResponse | null> {
  const [owner, repo] = source.split('/');
  const downloadUrl =
    BLOB_ALLOWED_REPOS[source.toLowerCase()]?.downloadUrl(slug) ??
    `${DOWNLOAD_BASE_URL}/api/download/${encodeURIComponent(owner!)}/${encodeURIComponent(repo!)}/${encodeURIComponent(slug)}`;
  const response = await fetchWithTimeout(downloadUrl);
  return response?.ok
    ? ((await response.json().catch(() => null)) as SkillDownloadResponse | null)
    : null;
}

function getSkillFolderPath(skillMdPath: string): string {
  return skillMdPath.toLowerCase() === 'skill.md' ? '' : skillMdPath.slice(0, -9);
}

function gitBlobSha(contents: string): string {
  return createHash('sha1')
    .update(`blob ${Buffer.byteLength(contents, 'utf8')}\0`)
    .update(contents, 'utf8')
    .digest('hex');
}

function hasCurrentSnapshot(
  tree: RepoTree,
  skillMdPath: string,
  files: SkillSnapshotFile[]
): boolean {
  const folderPath = getSkillFolderPath(skillMdPath);
  const folderPrefix = folderPath ? `${folderPath}/` : '';
  const treeBlobs = new Map(
    tree.tree
      .filter((entry) => entry.type === 'blob' && entry.path.startsWith(folderPrefix))
      .map((entry) => [entry.path.slice(folderPrefix.length), entry.sha])
  );

  const requiredPaths = folderPath
    ? [...treeBlobs.keys()].filter((path) => !isExcludedPath(path))
    : [skillMdPath];
  const snapshotPaths = new Set(files.map((file) => file.path));
  if (!requiredPaths.every((path) => snapshotPaths.has(path))) return false;

  // Verify every installed file's Git blob SHA against the tree to catch stale snapshots.
  return files.every((file) => treeBlobs.get(file.path) === gitBlobSha(file.contents));
}

/**
 * Whether a discovered SKILL.md lives inside a skills-dir plugin folder (a
 * folder with `.claude-plugin/plugin.json` and no `SKILL.md` of its own).
 *
 * Blob snapshots are per skill folder and cannot carry the plugin manifest or
 * hooks, so those trees use the clone path, which installs the plugin whole.
 */
function isInsideSkillsDirPlugin(blobPaths: Set<string>, skillMdPath: string): boolean {
  const segments = skillMdPath.split('/').slice(0, -1);
  // Start above the skill's own folder: its SKILL.md is not a second skill.
  for (let depth = segments.length - 1; depth > 0; depth--) {
    const dir = segments.slice(0, depth).join('/');
    if (blobPaths.has(`${dir}/SKILL.md`)) return false;
    if (blobPaths.has(`${dir}/.claude-plugin/plugin.json`)) return true;
  }
  return false;
}

/** Resolve skills via the blob fast path; returns `null` to fall back to git clone. */
export async function tryBlobInstall(
  ownerRepo: string,
  options: {
    subpath?: string;
    skillFilter?: string;
    /** Choose from the discovered skills before downloading snapshots. Null falls back to git. */
    selectSkills?: (candidates: Skill[]) => Skill[] | null;
    ref?: string;
    getToken?: () => string | null;
    includeInternal?: boolean;
    onFallback?: (fallback: BlobFallback) => void;
  } = {}
): Promise<BlobInstallResult | null> {
  // Snapshots are not ref-bound, so pinned refs must clone.
  if (options.ref !== undefined || !GITHUB_FULL_NAME.test(ownerRepo)) return null;

  // Blob fast path targets github.com only; ignore GH_HOST.
  const tree = await fetchRepoTree(ownerRepo, options.ref, options.getToken, 'github.com');
  if (!tree) {
    options.onFallback?.({
      reason: _rateLimitedThisSession ? 'rate-limited' : 'tree-unavailable',
    });
    return null;
  }

  // Check tree before fetching skills.sh.json to avoid wasted requests.
  let trimmedSubpath = '';
  if (options.subpath) {
    let end = options.subpath.length;
    while (end > 0 && options.subpath.charCodeAt(end - 1) === 47) end--;
    trimmedSubpath = options.subpath.slice(0, end);
  }
  const configPath = `${trimmedSubpath ? `${trimmedSubpath}/` : ''}${SKILLS_SH_CONFIG_FILE}`;
  const configContent = tree.tree.some(
    (entry) => entry.type === 'blob' && entry.path === configPath
  )
    ? await fetchRawContent(ownerRepo, tree.branch, configPath)
    : null;
  const extraContainers = configContent ? parseSkillsShPaths(configContent) : [];
  let skillMdPaths = findSkillMdPaths(tree, options.subpath, extraContainers);
  if (skillMdPaths.length === 0) return null;

  // A skills-dir plugin must install as one folder; per-skill snapshots cannot
  // represent that, so let the caller clone and install the plugin whole.
  const blobPaths = new Set(
    tree.tree.filter((entry) => entry.type === 'blob').map((entry) => entry.path)
  );
  if (skillMdPaths.some((path) => isInsideSkillsDirPlugin(blobPaths, path))) return null;
  const filterSlug = options.skillFilter ? toSkillSlug(options.skillFilter) : null;
  if (filterSlug) {
    const matchedByFolder = skillMdPaths.filter((path) => {
      const segments = path.split('/');
      return segments.length >= 2 && toSkillSlug(segments[segments.length - 2]!) === filterSlug;
    });
    if (matchedByFolder.length > 0) skillMdPaths = matchedByFolder;
  }

  // Fetch SKILL.md unauthenticated from raw.githubusercontent.com before contacting skills.sh
  // so private repos resolved via auth tree fetches never leak identifiers.
  const rawFetches = await Promise.all(
    skillMdPaths.map(async (mdPath) => ({
      mdPath,
      content: await fetchRawContent(ownerRepo, tree.branch, mdPath),
    }))
  );

  // Require complete metadata before selection so literal exclusions cannot misbehave.
  if (options.selectSkills) {
    const hashes = new Map(tree.tree.map((entry) => [entry.path, entry.sha]));
    if (
      rawFetches.some(
        ({ mdPath, content }) => content === null || gitBlobSha(content) !== hashes.get(mdPath)
      )
    ) {
      return null;
    }
  }

  const parsedSkills: Array<Skill & { repoPath: string; slug: string }> = [];

  for (const { mdPath, content } of rawFetches) {
    if (!content) continue;
    const { data } = parseFrontmatter(content);
    if (
      typeof data.name !== 'string' ||
      !data.name ||
      typeof data.description !== 'string' ||
      !data.description
    ) {
      continue;
    }
    if (isInternalSkill(data.metadata) && !options.includeInternal) continue;
    const name = sanitizeMetadata(data.name);
    parsedSkills.push({
      repoPath: mdPath,
      path: '',
      name,
      description: sanitizeMetadata(data.description),
      rawContent: content,
      slug: toSkillSlug(name),
      metadata: data.metadata as Record<string, unknown> | undefined,
    });
  }
  if (parsedSkills.length === 0) return null;

  let filteredSkills = parsedSkills;
  if (options.selectSkills) {
    const selected = options.selectSkills(parsedSkills);
    if (selected === null) return null;
    const selectedSkills = new Set(selected);
    filteredSkills = parsedSkills.filter((skill) => selectedSkills.has(skill));
  } else if (filterSlug) {
    const matchedByName = parsedSkills.filter((skill) => skill.slug === filterSlug);
    if (matchedByName.length > 0) filteredSkills = matchedByName;
  }

  const source = ownerRepo.toLowerCase();
  const downloadPromises = filteredSkills.map(async (skill) => ({
    skill,
    download: await fetchSkillDownload(source, skill.slug),
  }));
  const commitPromise = fetchTreeCommit(ownerRepo, tree, options.getToken, 'github.com').catch(
    () => null
  );
  const downloads = await Promise.all(downloadPromises);

  // Fall back to clone on any failed download (no partial blob installs).
  if (downloads.some(({ download }) => download === null)) return null;

  const blobSkills: BlobSkill[] = downloads.map(({ skill, download }) => {
    const folderPath = getSkillFolderPath(skill.repoPath);

    // Root-level skills install SKILL.md only, not the whole repo.
    const files = folderPath
      ? download!.files
      : download!.files.filter((file) => file.path.toLowerCase() === 'skill.md');

    // Restore executable bit from tree mode (snapshots omit modes).
    const folderPrefix = folderPath ? `${folderPath}/` : '';
    const executables = new Set(
      tree.tree
        .filter((entry) => entry.mode === '100755' && entry.path.startsWith(folderPrefix))
        .map((entry) => entry.path.slice(folderPrefix.length))
    );

    return {
      name: skill.name,
      description: skill.description,
      path: '',
      rawContent: skill.rawContent,
      metadata: skill.metadata,
      files,
      executables,
      // Compute hash locally so lock entries match git-clone installs.
      snapshotHash: hashSkillFiles(
        files
          .filter((file) => !isExcludedPath(file.path))
          .map((file) => ({ path: file.path, content: file.contents }))
      ),
      repoPath: skill.repoPath,
    };
  });

  // Fall back to clone if snapshot bytes lag behind the repo tree.
  const allCurrent = blobSkills.every((skill) =>
    hasCurrentSnapshot(tree, skill.repoPath, skill.files)
  );
  if (!allCurrent) return null;

  const commit = await commitPromise;
  return { skills: blobSkills, tree, ...(commit && { commit }) };
}

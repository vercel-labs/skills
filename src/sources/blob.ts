/**
 * Blob-based skill download utilities.
 *
 * Enables fast skill installation by fetching pre-built skill snapshots
 * from the skills.sh download API instead of cloning git repos.
 *
 * Flow:
 *   1. GitHub Trees API -> discover SKILL.md locations
 *   2. raw.githubusercontent.com -> fetch frontmatter anonymously to get skill names
 *   3. skills.sh/api/download -> fetch full file contents from cached blob
 */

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
import { CONTAINER_SKIP_DIRS, isInternalSkill } from '../skills/discovery.ts';

export interface SkillSnapshotFile {
  path: string;
  contents: string;
}

export interface SkillDownloadResponse {
  files: SkillSnapshotFile[];
  hash: string; // skillsComputedHash
}

/**
 * A skill resolved from blob storage, carrying file contents in memory
 * instead of referencing a directory on disk.
 */
export interface BlobSkill extends Skill {
  files: SkillSnapshotFile[];
  /** Snapshot paths that are executable (Git mode 100755) in the repo tree. */
  executables: ReadonlySet<string>;
  snapshotHash: string;
  /** Path of the SKILL.md within the repo (e.g., "skills/react-best-practices/SKILL.md"). */
  repoPath: string;
}

export interface TreeEntry {
  path: string;
  type: 'blob' | 'tree';
  sha: string;
  size?: number;
  /** Git file mode, e.g. `120000` for a symlink (passed through from the Trees API). */
  mode?: string;
}

export interface RepoTree {
  sha: string;
  branch: string;
  tree: TreeEntry[];
}

/** What `GET repos/<owner>/<repo>` says about a GitHub repository. */
export interface GitHubRepoInfo {
  private: boolean | null;
  /** Canonical `owner/repo`, which differs from the request after a rename. */
  fullName: string | null;
}

export interface BlobInstallResult {
  /** Downloaded skills, which can be empty if the caller selected none. */
  skills: BlobSkill[];
  tree: RepoTree;
  /** Commit whose tree the snapshots were checked against, when it could be read. */
  commit?: string;
}

/** Why the repo tree could not be read, so the caller can tell the user what to fix. */
export type BlobFallbackReason = 'rate-limited' | 'tree-unavailable';

export interface BlobFallback {
  reason: BlobFallbackReason;
}

const DOWNLOAD_BASE_URL = process.env.SKILLS_DOWNLOAD_URL || 'https://skills.sh';
const FETCH_TIMEOUT_MS = 10_000;
const GH_API_MAX_BUFFER = 16 * 1024 * 1024;

/** Known directories where SKILL.md files are commonly found (relative to repo root). */
const PRIORITY_PREFIXES = [
  '',
  'skills/',
  'skills/.curated/',
  'skills/.experimental/',
  'skills/.system/',
  ...AGENT_PROJECT_SKILL_DIRS.map((dir) => `${dir}/`),
];

// Repos that self-host their downloads on the blob fast-path.
export const BLOB_ALLOWED_REPOS: Record<string, { downloadUrl: (slug: string) => string }> = {
  'zapier/connectors': {
    downloadUrl: (slug) =>
      `https://connectors-skills.zapier.com/download/${encodeURIComponent(slug)}/snapshot.json`,
  },
};

/**
 * Convert a skill name to a URL-safe slug.
 * Must match the server-side toSkillSlug() exactly.
 */
export function toSkillSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Within-process memos:
 * - Once the GitHub API rate-limits this IP, skip straight to auth fallback
 *   instead of burning round trips on requests guaranteed to 403.
 * - Once `gh` returns ENOENT, stop spawning it for the rest of the process.
 */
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

  // GitHub signals rate-limit with 403 + X-RateLimit-Remaining: 0.
  // (A bare 403 means permission denied, which is not retryable here.)
  const rateLimited =
    response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0';
  // A private repo answers 401/404 to an anonymous request (GitHub hides its
  // existence); a token may turn that into a 200. See issue #1318.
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
      // Try the next candidate endpoint, then let the caller fall back to clone.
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

/**
 * GET the first target endpoint that answers, using lazy authentication:
 * unauthenticated first (60 req/hr per IP), retrying with an explicit token or
 * `gh api` (without exporting its stored credential) only on rate-limit 403 or
 * private-repo 401/404. A bare permission-denied 403 is not retried.
 * See issues #523 and #1318.
 */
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
      // Remember an IP-level rate limit so later calls skip the unauth pass.
      // A private-repo 404 is per-repo, not per-IP, so it must not set this flag.
      _rateLimitedThisSession = true;
      return (await fetchGitHubApiWithAvailableAuth(targets, host, getToken)) ?? unanswered;
    }
    if (result.authRetryable) {
      return fetchGitHubApiWithAvailableAuth(targets, host, getToken);
    }
  }
  return unanswered;
}

/**
 * Fetch a GitHub.com repository's visibility and canonical name.
 * Uses the same lazy authentication as fetchRepoTree.
 */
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

/**
 * Fetch the full recursive tree for a GitHub repo.
 * Tries branches in order: ref (if specified), then HEAD, main, and master.
 */
export function fetchRepoTree(
  ownerRepo: string,
  ref?: string,
  getToken?: () => string | null,
  host: string = getGitHubHost()
): Promise<RepoTree | null> {
  const branches = ref ? [ref] : ['HEAD', 'main', 'master'];
  const targets: ApiTarget<RepoTree>[] = branches.map((branch) => [
    `repos/${ownerRepo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    (data) => {
      const { sha, tree } = (data ?? {}) as { sha?: unknown; tree?: unknown };
      return typeof sha === 'string' && Array.isArray(tree)
        ? { sha, branch, tree: tree as TreeEntry[] }
        : null;
    },
  ]);
  return fetchFirstGitHubApi(ownerRepo, targets, host, getToken);
}

/**
 * The commit at the tip of `tree.branch`, when it is still the commit `tree` was read from.
 * Null when it cannot be read or the branch has moved since `tree` was fetched,
 * so a recorded commit always matches the files that were installed.
 */
export function fetchTreeCommit(
  ownerRepo: string,
  tree: RepoTree,
  getToken?: () => string | null,
  host: string = getGitHubHost()
): Promise<string | null> {
  // The list endpoint omits per-file stats, unlike `commits/<ref>`.
  const branchQuery = tree.branch === 'HEAD' ? '' : `&sha=${encodeURIComponent(tree.branch)}`;
  const parseCommit = (data: unknown): string | null => {
    const latest = (Array.isArray(data) ? data[0] : null) as {
      sha?: unknown;
      commit?: { tree?: { sha?: unknown } };
    } | null;
    const sha = latest?.sha;
    if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/i.test(sha)) return null;
    // Asked for a branch, the Trees API answers with the commit's SHA, not the root tree's.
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
  const content = await fetchFirstGitHubApi(
    ownerRepo,
    [[`repos/${ownerRepo}/git/blobs/${blobSha}`, parseBlobContent]],
    host,
    getToken
  );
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

/** Extract the folder hash (tree SHA) for a specific skill path from a repo tree. */
export function getSkillFolderHashFromTree(tree: RepoTree, skillPath: string): string | null {
  const folderPath = skillPath
    .replace(/\\/g, '/')
    .replace(/\/?skill\.md$/i, '')
    .replace(/\/$/, '');
  if (!folderPath) return tree.sha;

  const exact = tree.tree.find((entry) => entry.type === 'tree' && entry.path === folderPath);
  if (exact) return exact.sha;

  // Locks written before skill discovery preserved on-disk casing can hold a
  // differently-cased folder path (`skills/x` for a repo's `Skills/x`). Fall
  // back to a unique case-insensitive match so those skills stay trackable.
  const lowerFolderPath = folderPath.toLowerCase();
  const matches = tree.tree.filter(
    (entry) => entry.type === 'tree' && entry.path.toLowerCase() === lowerFolderPath
  );
  return matches.length === 1 ? matches[0]!.sha : null;
}

/**
 * Find all SKILL.md file paths in a repo tree, applying the same priority
 * directory logic as discoverSkills(). `extraContainers` are additional container
 * dirs relative to the search root (e.g. from skills.sh.json `paths`).
 */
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
  const lowerSkillMdSet = new Set(filteredPaths.map((path) => path.toLowerCase()));
  const extraPrefixes = new Set(
    extraContainers.map((dir) => `${dir}/`).filter((prefix) => !PRIORITY_PREFIXES.includes(prefix))
  );
  // A subpath that is itself a `skills` dir (without its own `skills/` subdir)
  // is walked as a container, matching discoverSkills().
  const subpathIsContainer =
    (subpathPrefix === 'skills/' || subpathPrefix.endsWith('/skills/')) &&
    !tree.tree.some((entry) => entry.path.startsWith(`${subpathPrefix}skills/`));

  for (const priorityPrefix of [...PRIORITY_PREFIXES, ...extraPrefixes]) {
    const fullPrefix = subpathPrefix + priorityPrefix;
    const isContainer = priorityPrefix !== '' || subpathIsContainer;
    // Declared containers only search their children, like the disk walk.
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
        // Catalog-layout nesting under a known container (e.g., skills/<category>/<skill>/SKILL.md).
        // Skip if an ancestor dir already has its own SKILL.md or any segment is an ignored directory.
        const skillDirs = parts.slice(0, -1);
        const hasAncestorSkill = skillDirs.slice(0, -1).some((_, index) => {
          const ancestorPath = skillDirs.slice(0, index + 1).join('/');
          return lowerSkillMdSet.has(`${fullPrefix}${ancestorPath}/skill.md`.toLowerCase());
        });
        if (skillDirs.every((dir) => !CONTAINER_SKIP_DIRS.has(dir)) && !hasAncestorSkill) {
          found.add(skillMdPath);
        }
      }
    }
  }

  if (found.size > 0) return [...found];
  // Fallback: return all SKILL.md files up to 5 levels deep (5 dirs + SKILL.md itself).
  return filteredPaths.filter((path) => path.split('/').length <= 6);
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

  // Root skills install only SKILL.md; nested skills need every installable blob.
  const requiredPaths = folderPath
    ? [...treeBlobs.keys()].filter((path) => !isExcludedPath(path))
    : [skillMdPath];
  const snapshotPaths = new Set(files.map((file) => file.path));
  if (!requiredPaths.every((path) => snapshotPaths.has(path))) return false;

  // A complete snapshot can still lag behind the tree used for update tracking.
  // Compare every installed file's Git blob SHA, including files deleted upstream.
  return files.every((file) => treeBlobs.get(file.path) === gitBlobSha(file.contents));
}

/**
 * Attempt to resolve skills from a GitHub repo via the blob fast path instead of cloning.
 * Returns null when the caller should fall back to git clone.
 */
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
  // Snapshot downloads are keyed only by owner, repository, and skill slug. They
  // are not bound to the requested ref, so an explicit ref must use git clone.
  if (options.ref !== undefined || !GITHUB_FULL_NAME.test(ownerRepo)) return null;

  // 1. Fetch the full repo tree. The blob path serves github.com repositories only,
  // so GH_HOST must not decide where the API request or its token goes.
  const tree = await fetchRepoTree(ownerRepo, options.ref, options.getToken, 'github.com');
  if (!tree) {
    options.onFallback?.({
      reason: _rateLimitedThisSession ? 'rate-limited' : 'tree-unavailable',
    });
    return null;
  }

  // 2. Discover SKILL.md paths, including container dirs declared in skills.sh.json.
  // Checking the tree first avoids an extra request when the repo has no config file.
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

  // 3. Narrow down by folder name when a skill filter (owner/repo@skill) is set.
  const filterSlug = options.skillFilter ? toSkillSlug(options.skillFilter) : null;
  if (filterSlug) {
    const matchedByFolder = skillMdPaths.filter((path) => {
      const segments = path.split('/');
      return segments.length >= 2 && toSkillSlug(segments[segments.length - 2]!) === filterSlug;
    });
    if (matchedByFolder.length > 0) skillMdPaths = matchedByFolder;
  }

  // 4. Fetch SKILL.md content anonymously from raw.githubusercontent.com in parallel.
  // Do not contact skills.sh before this succeeds: an authenticated tree fetch can
  // resolve a private repo, and the anonymous raw fetch prevents leaking private
  // repo/skill identifiers to skills.sh.
  const rawFetches = await Promise.all(
    skillMdPaths.map(async (mdPath) => ({
      mdPath,
      content: await fetchRawContent(ownerRepo, tree.branch, mdPath),
    }))
  );

  // Selection depends on every name in the tree. Missing or stale metadata
  // could turn a literal exclusion into a glob and silently skip another skill.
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

  // 5. Fetch full snapshots from skills.sh download API in parallel,
  // overlapped with resolving the tree's commit SHA.
  const source = ownerRepo.toLowerCase();
  const downloadPromises = filteredSkills.map(async (skill) => ({
    skill,
    download: await fetchSkillDownload(source, skill.slug),
  }));
  const commitPromise = fetchTreeCommit(ownerRepo, tree, options.getToken, 'github.com').catch(
    () => null
  );
  const downloads = await Promise.all(downloadPromises);

  // If ANY download failed, fall back to clone — we don't do partial blob installs.
  if (downloads.some(({ download }) => download === null)) return null;

  // 6. Convert to BlobSkill objects.
  const blobSkills: BlobSkill[] = downloads.map(({ skill, download }) => {
    const folderPath = getSkillFolderPath(skill.repoPath);

    // A root-level SKILL.md means the repository root is a skill entrypoint, not that
    // the entire repo is installable payload. Keep root skills to their SKILL.md.
    const files = folderPath
      ? download!.files
      : download!.files.filter((file) => file.path.toLowerCase() === 'skill.md');

    // Snapshots carry no file modes, so take the executable bit from the tree.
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
      // Hash locally rather than trusting download.hash, so the lock records the
      // same computedHash a clone install of this skill would.
      snapshotHash: hashSkillFiles(
        files
          .filter((file) => !isExcludedPath(file.path))
          .map((file) => ({ path: file.path, content: file.contents }))
      ),
      repoPath: skill.repoPath,
    };
  });

  // A successful response can still be incomplete or stale. Only install bytes
  // that match the tree used for update tracking; otherwise use the clone path.
  const allCurrent = blobSkills.every((skill) =>
    hasCurrentSnapshot(tree, skill.repoPath, skill.files)
  );
  if (!allCurrent) return null;

  const commit = await commitPromise;
  return { skills: blobSkills, tree, ...(commit && { commit }) };
}

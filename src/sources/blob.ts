/**
 * Blob-based skill download utilities.
 *
 * Enables fast skill installation by fetching pre-built skill snapshots
 * from the skills.sh download API instead of cloning git repos.
 *
 * Flow:
 *   1. GitHub Trees API → discover SKILL.md locations
 *   2. raw.githubusercontent.com → fetch frontmatter to get skill names
 *   3. skills.sh/api/download → fetch full file contents from cached blob
 */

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

// ─── Types ───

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
  /** Files from the blob snapshot */
  files: SkillSnapshotFile[];
  /** Snapshot paths that are executable (Git mode 100755) in the repo tree */
  executables: ReadonlySet<string>;
  /** skillsComputedHash from the blob snapshot */
  snapshotHash: string;
  /** Path of the SKILL.md within the repo (e.g., "skills/react-best-practices/SKILL.md") */
  repoPath: string;
}

// ─── Constants ───

const DOWNLOAD_BASE_URL = process.env.SKILLS_DOWNLOAD_URL || 'https://skills.sh';

// Repos that self-host their downloads on the blob fast-path
export const BLOB_ALLOWED_REPOS: Record<string, { downloadUrl: (slug: string) => string }> = {
  'zapier/connectors': {
    downloadUrl: (slug) =>
      `https://connectors-skills.zapier.com/download/${encodeURIComponent(slug)}/snapshot.json`,
  },
};

/** Timeout for individual HTTP fetches (ms) */
const FETCH_TIMEOUT = 10_000;
const GH_API_MAX_BUFFER = 16 * 1024 * 1024;

// ─── Slug computation ───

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

// ─── GitHub Trees API ───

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

/**
 * Within-process memo: once we've discovered that the GitHub API has
 * rate-limited this IP, subsequent calls skip straight to the auth fallback
 * instead of burning round trips on requests guaranteed to 403.
 */
let _rateLimitedThisSession = false;
let _ghCliUnavailable = false;

/** For tests only. */
export function resetRepoTreeAuthState(): void {
  _rateLimitedThisSession = false;
  _ghCliUnavailable = false;
}

interface ApiFetchResult<T> {
  value: T | null;
  rateLimited: boolean;
  authRetryable: boolean;
}

/** Reads one response body into the value a caller wants, or null when it is not one. */
type ApiParser<T> = (data: unknown) => T | null;

async function fetchGitHubApi<T>(
  endpoint: string,
  token: string | null,
  parse: ApiParser<T>,
  githubHost: string
): Promise<ApiFetchResult<T>> {
  try {
    const apiBase =
      githubHost === 'github.com' ? 'https://api.github.com' : `https://${githubHost}/api/v3`;
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github.v3+json',
      'User-Agent': 'skills-cli',
    };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const response = await fetch(`${apiBase}/${endpoint}`, {
      headers,
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
    });

    if (response.ok) {
      return { value: parse(await response.json()), rateLimited: false, authRetryable: false };
    }

    // GitHub signals rate-limit with 403 + X-RateLimit-Remaining: 0.
    // (A bare 403 means permission denied, which is not retryable here.)
    const rateLimited =
      response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0';
    // A private repo answers 401/404 to an anonymous request (GitHub hides its
    // existence); a token may turn that into a 200. See issue #1318.
    const authRetryable = response.status === 401 || response.status === 404;
    return { value: null, rateLimited, authRetryable };
  } catch {
    return { value: null, rateLimited: false, authRetryable: false };
  }
}

async function fetchGitHubApiWithToken<T>(
  endpoints: string[],
  parsers: ApiParser<T>[],
  getToken: () => string | null,
  host: string
): Promise<T | null> {
  const token = getToken();
  if (!token) return null;
  for (const [index, endpoint] of endpoints.entries()) {
    const result = await fetchGitHubApi(endpoint, token, parsers[index]!, host);
    if (result.value) return result.value;
  }
  return null;
}

async function fetchGitHubApiWithGitHubCli<T>(
  endpoints: string[],
  parsers: ApiParser<T>[],
  host: string
): Promise<T | null> {
  if (_ghCliUnavailable) return null;
  for (const [index, endpoint] of endpoints.entries()) {
    try {
      const stdout = await new Promise<string>((resolve, reject) => {
        execFile(
          'gh',
          ['api', endpoint, '--method', 'GET', '--hostname', host],
          {
            encoding: 'utf8',
            timeout: FETCH_TIMEOUT,
            maxBuffer: GH_API_MAX_BUFFER,
            windowsHide: true,
            env: { ...process.env, GH_PROMPT_DISABLED: '1' },
          },
          (error, output) => {
            if (error) reject(error);
            else resolve(output);
          }
        );
      });
      const value = parsers[index]!(JSON.parse(stdout));
      if (value) return value;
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
  endpoints: string[],
  parsers: ApiParser<T>[],
  host: string,
  getToken?: () => string | null
): Promise<T | null> {
  if (getToken) {
    const value = await fetchGitHubApiWithToken(endpoints, parsers, getToken, host);
    if (value) return value;
  }
  return fetchGitHubApiWithGitHubCli(endpoints, parsers, host);
}

/**
 * GET the first of `endpoints` (paths under the API root) that answers, read
 * with the parser at the same index. Returns null when none does.
 *
 * Authentication is lazy: by default the call goes out unauthenticated,
 * which is enough for the vast majority of users (60 req/hr per IP). We only
 * retry with available authentication when the unauthenticated attempt fails
 * in a way credentials can fix: a rate-limit 403, or the 401/404 a private repo
 * returns to anonymous requests. Explicit environment tokens are tried first;
 * then `gh api` uses GitHub CLI authentication without exporting its stored
 * credential. A bare permission-denied 403 is not retried. See issues #523
 * and #1318.
 */
async function fetchFirstGitHubApi<T>(
  endpoints: string[],
  parsers: ApiParser<T>[],
  host: string,
  getToken?: () => string | null
): Promise<T | null> {
  // Fast path: once we've seen a rate limit in this process, don't bother
  // retrying unauth on subsequent calls. Go straight to auth.
  if (_rateLimitedThisSession) {
    return fetchGitHubApiWithAvailableAuth(endpoints, parsers, host, getToken);
  }

  // First pass: unauthenticated.
  let rateLimited = false;
  let authRetryable = false;
  for (const [index, endpoint] of endpoints.entries()) {
    const result = await fetchGitHubApi(endpoint, null, parsers[index]!, host);
    if (result.value) return result.value;
    if (result.rateLimited) {
      // All endpoints share the same rate-limit bucket on this IP, so it's
      // pointless to keep trying other endpoints in this pass.
      rateLimited = true;
      break;
    }
    if (result.authRetryable) {
      // A private repo answers 401/404 to anonymous requests on every endpoint,
      // so stop and retry the whole set once with a token.
      authRetryable = true;
      break;
    }
  }

  if (!(rateLimited || authRetryable)) return null;

  // Remember an IP-level rate limit so later calls skip the unauth pass.
  // A private-repo 404 is per-repo, not per-IP, so it must not set this flag.
  if (rateLimited) _rateLimitedThisSession = true;

  return fetchGitHubApiWithAvailableAuth(endpoints, parsers, host, getToken);
}

/** What `GET repos/<owner>/<repo>` says about a GitHub repository. */
export interface GitHubRepoInfo {
  private: boolean;
  /** Canonical `owner/repo`, which differs from the request after a rename. */
  fullName: string | null;
}

/**
 * Fetch a GitHub.com repository's visibility and canonical name.
 * Returns null when GitHub does not answer with the repository.
 * Uses the same lazy authentication as fetchRepoTree, so a rate-limited IP
 * falls back to an explicit token or `gh api` instead of returning null.
 */
export async function fetchRepoInfo(
  ownerRepo: string,
  getToken?: () => string | null
): Promise<GitHubRepoInfo | null> {
  if (!GITHUB_FULL_NAME.test(ownerRepo)) return null;
  return fetchFirstGitHubApi(
    [`repos/${ownerRepo}`],
    [
      (data: unknown): GitHubRepoInfo | null => {
        if (!data || typeof data !== 'object') return null;
        const { private: isPrivate, full_name: fullName } = data as {
          private?: unknown;
          full_name?: unknown;
        };
        return {
          private: isPrivate === true,
          fullName:
            typeof fullName === 'string' && GITHUB_FULL_NAME.test(fullName) ? fullName : null,
        };
      },
    ],
    'github.com',
    getToken
  );
}

/**
 * Fetch the full recursive tree for a GitHub repo.
 * Returns the tree data including all entries, or null on failure.
 * Tries branches in order: ref (if specified), then HEAD, main, and master.
 * `host` is the GitHub host to query; it defaults to the one `GH_HOST` selects.
 * See fetchFirstGitHubApi for how authentication is used.
 */
export async function fetchRepoTree(
  ownerRepo: string,
  ref?: string,
  getToken?: () => string | null,
  host: string = getGitHubHost()
): Promise<RepoTree | null> {
  if (!GITHUB_FULL_NAME.test(ownerRepo)) return null;
  const branches = ref ? [ref] : ['HEAD', 'main', 'master'];
  return fetchFirstGitHubApi(
    branches.map(
      (branch) => `repos/${ownerRepo}/git/trees/${encodeURIComponent(branch)}?recursive=1`
    ),
    branches.map((branch) => (data: unknown): RepoTree | null => {
      const { sha, tree } = (data ?? {}) as { sha?: unknown; tree?: unknown };
      if (typeof sha !== 'string' || !Array.isArray(tree)) return null;
      return { sha, branch, tree: tree as TreeEntry[] };
    }),
    host,
    getToken
  );
}

/**
 * The commit at the tip of `tree.branch`, when it is still the commit `tree` was read from.
 * Null when it cannot be read or the branch has moved since `tree` was fetched,
 * so a recorded commit always matches the files that were installed.
 */
export async function fetchTreeCommit(
  ownerRepo: string,
  tree: RepoTree,
  getToken?: () => string | null,
  host: string = getGitHubHost()
): Promise<string | null> {
  if (!GITHUB_FULL_NAME.test(ownerRepo)) return null;
  // The list endpoint omits per-file stats, unlike `commits/<ref>`.
  const branch = tree.branch === 'HEAD' ? '' : `&sha=${encodeURIComponent(tree.branch)}`;
  return fetchFirstGitHubApi(
    [`repos/${ownerRepo}/commits?per_page=1${branch}`],
    [
      (data: unknown): string | null => {
        const latest = (Array.isArray(data) ? data[0] : null) as {
          sha?: unknown;
          commit?: { tree?: { sha?: unknown } };
        } | null;
        const sha = latest?.sha;
        if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/i.test(sha)) return null;
        // Asked for a branch, the Trees API answers with the commit's SHA, not the root tree's
        const matches = sha === tree.sha || latest?.commit?.tree?.sha === tree.sha;
        return matches ? sha.toLowerCase() : null;
      },
    ],
    host,
    getToken
  );
}

/**
 * Extract the folder hash (tree SHA) for a specific skill path from a repo tree.
 * This replaces the per-skill GitHub API call previously done in fetchSkillFolderHash().
 */
export function getSkillFolderHashFromTree(tree: RepoTree, skillPath: string): string | null {
  let folderPath = skillPath.replace(/\\/g, '/');

  // Remove SKILL.md suffix to get folder path (case-insensitive)
  if (folderPath.toLowerCase().endsWith('/skill.md')) {
    folderPath = folderPath.slice(0, -9);
  } else if (folderPath.toLowerCase().endsWith('skill.md')) {
    folderPath = folderPath.slice(0, -8);
  }
  if (folderPath.endsWith('/')) {
    folderPath = folderPath.slice(0, -1);
  }

  // Root-level skill
  if (!folderPath) {
    return tree.sha;
  }

  const entry = tree.tree.find((e) => e.type === 'tree' && e.path === folderPath);
  return entry?.sha ?? null;
}

// ─── Skill discovery from tree ───

/** Known directories where SKILL.md files are commonly found (relative to repo root) */
const PRIORITY_PREFIXES = [
  '',
  'skills/',
  'skills/.curated/',
  'skills/.experimental/',
  'skills/.system/',
  ...AGENT_PROJECT_SKILL_DIRS.map((dir) => `${dir}/`),
];

/**
 * Find all SKILL.md file paths in a repo tree.
 * Applies the same priority directory logic as discoverSkills().
 * If subpath is set, only searches within that subtree.
 * `extraContainers` are additional container dirs relative to the search root
 * (e.g. from skills.sh.json `paths`), searched like `skills/`.
 */
export function findSkillMdPaths(
  tree: RepoTree,
  subpath?: string,
  extraContainers: string[] = []
): string[] {
  // Find all blob entries that are SKILL.md files (case-insensitive)
  const allSkillMds = tree.tree
    .filter((e) => e.type === 'blob' && e.path.split('/').at(-1)!.toLowerCase() === 'skill.md')
    .map((e) => e.path);

  // Apply subpath filter
  const prefix = subpath ? (subpath.endsWith('/') ? subpath : subpath + '/') : '';
  const filtered = prefix
    ? allSkillMds.filter((p) => p.startsWith(prefix) || p === prefix + 'SKILL.md')
    : allSkillMds;

  if (filtered.length === 0) return [];

  // Check priority directories first (same order as discoverSkills).
  // Non-root prefixes also accept paths up to depth 3 so the blob fast path stays
  // in sync with the on-disk walk's catalog-layout discovery.
  const priorityResults: string[] = [];
  const seen = new Set<string>();
  // Mirror of SKIP_DIRS at the top of src/skills/discovery.ts. Kept local to avoid
  // a cross-file import; if these ever drift, update both.
  const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '__pycache__']);
  const lowerSkillMdSet = new Set(filtered.map((p) => p.toLowerCase()));

  const extraPrefixes = extraContainers.reduce((prefixes, dir) => {
    const prefix = `${dir}/`;
    if (!PRIORITY_PREFIXES.includes(prefix)) prefixes.add(prefix);
    return prefixes;
  }, new Set<string>());
  const priorityPrefixes = [...PRIORITY_PREFIXES, ...extraPrefixes];

  for (const priorityPrefix of priorityPrefixes) {
    const fullPrefix = prefix + priorityPrefix;
    const isContainer = priorityPrefix !== '';
    // Declared containers only search their children, like the disk walk.
    const isExtraContainer = extraPrefixes.has(priorityPrefix);

    for (const skillMd of filtered) {
      // Check if this SKILL.md is directly inside the priority dir (one level deep)
      if (!skillMd.startsWith(fullPrefix)) continue;
      const rest = skillMd.slice(fullPrefix.length);

      // Direct SKILL.md in the priority dir (e.g., "skills/SKILL.md")
      if (rest.toLowerCase() === 'skill.md') {
        if (isExtraContainer) continue;
        if (!seen.has(skillMd)) {
          priorityResults.push(skillMd);
          seen.add(skillMd);
        }
        continue;
      }

      // SKILL.md one level deep (e.g., "skills/react-best-practices/SKILL.md")
      const parts = rest.split('/');
      if (parts.length === 2 && parts[1]!.toLowerCase() === 'skill.md') {
        if (!seen.has(skillMd)) {
          priorityResults.push(skillMd);
          seen.add(skillMd);
        }
        continue;
      }

      // SKILL.md two or three levels deep under a known container prefix
      // (e.g., "skills/<category>/<category>/<skill>/SKILL.md"). Skip if an
      // ancestor dir already has its own SKILL.md (no descent past), or if
      // any path segment is an ignored directory.
      const skillDirs = parts.slice(0, -1);
      const hasAncestorSkill = skillDirs.slice(0, -1).some((_, index) => {
        const ancestorPath = skillDirs.slice(0, index + 1).join('/');
        return lowerSkillMdSet.has(`${fullPrefix}${ancestorPath}/SKILL.md`.toLowerCase());
      });
      if (
        isContainer &&
        parts.length >= 3 &&
        parts.length <= DEFAULT_SKILL_CONTAINER_DEPTH + 1 &&
        parts.at(-1)!.toLowerCase() === 'skill.md' &&
        skillDirs.every((part) => !SKIP_DIRS.has(part)) &&
        !hasAncestorSkill
      ) {
        if (!seen.has(skillMd)) {
          priorityResults.push(skillMd);
          seen.add(skillMd);
        }
      }
    }
  }

  // If we found skills in priority dirs, return those
  if (priorityResults.length > 0) return priorityResults;

  // Fallback: return all SKILL.md files found (limited to 5 levels deep)
  return filtered.filter((p) => {
    const depth = p.split('/').length;
    return depth <= 6; // 5 levels + the SKILL.md file itself
  });
}

// ─── Fetching skill content ───

/**
 * Fetch a single file (e.g. a SKILL.md for its frontmatter) from
 * raw.githubusercontent.com. Returns the raw content string, or null on failure.
 */
async function fetchRawContent(
  ownerRepo: string,
  branch: string,
  filePath: string
): Promise<string | null> {
  try {
    const url = `https://raw.githubusercontent.com/${ownerRepo}/${branch}/${filePath}`;
    const response = await fetch(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
    });
    if (!response.ok) return null;
    return await response.text();
  } catch {
    return null;
  }
}

/**
 * Read the `paths` declared in skills.sh.json at the search root, mirroring
 * discoverSkills(). Only fetches when the tree contains the file.
 */
async function fetchSkillsShPaths(
  ownerRepo: string,
  tree: RepoTree,
  subpath?: string
): Promise<string[]> {
  const root = subpath ? subpath.replace(/\/+$/, '') + '/' : '';
  const configPath = root + SKILLS_SH_CONFIG_FILE;
  if (!tree.tree.some((e) => e.type === 'blob' && e.path === configPath)) return [];

  const content = await fetchRawContent(ownerRepo, tree.branch, configPath);
  return content ? parseSkillsShPaths(content) : [];
}

/**
 * Fetch a skill's full file contents from the skills.sh download API.
 * Returns the files array and content hash, or null on failure.
 */
async function fetchSkillDownload(
  source: string,
  slug: string
): Promise<SkillDownloadResponse | null> {
  try {
    const [owner, repo] = source.split('/');
    const defaultUrl = `${DOWNLOAD_BASE_URL}/api/download/${encodeURIComponent(owner!)}/${encodeURIComponent(repo!)}/${encodeURIComponent(slug)}`;
    // Self-hosted repos build their own URL; otherwise fall back to the default.
    const selfHosted = BLOB_ALLOWED_REPOS[source.toLowerCase()]?.downloadUrl(slug);
    const url = selfHosted ?? defaultUrl;
    const response = await fetch(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
    });
    if (!response.ok) return null;
    return (await response.json()) as SkillDownloadResponse;
  } catch {
    return null;
  }
}

// ─── Main entry point ───

export interface BlobInstallResult {
  skills: BlobSkill[];
  tree: RepoTree;
  /** Commit whose tree the snapshots were checked against, when it could be read. */
  commit?: string;
}

/** The installed copy's computedHash: only the files the installer writes count. */
function computeSnapshotHash(files: SkillSnapshotFile[]): string {
  return hashSkillFiles(
    files
      .filter((file) => !isExcludedPath(file.path))
      .map((file) => ({ path: file.path, content: file.contents }))
  );
}

function getSkillFolderPath(skillMdPath: string): string {
  const pathLower = skillMdPath.toLowerCase();
  if (pathLower.endsWith('/skill.md')) return skillMdPath.slice(0, -9);
  if (pathLower === 'skill.md') return '';
  return skillMdPath.slice(0, -(1 + 'SKILL.md'.length));
}

// Cached snapshots do not need files that the clone installer omits, but every
// other repository blob in a nested skill must be present.
function isInstallableSnapshotPath(path: string): boolean {
  return !isExcludedPath(path);
}

function hasCurrentSnapshot(
  tree: RepoTree,
  skillMdPath: string,
  files: SkillSnapshotFile[]
): boolean {
  const folderPath = getSkillFolderPath(skillMdPath);
  const folderPrefix = folderPath ? `${folderPath}/` : '';
  const blobs = new Map(
    tree.tree
      .filter((entry) => entry.type === 'blob' && entry.path.startsWith(folderPrefix))
      .map((entry) => [entry.path.slice(folderPrefix.length), entry.sha])
  );

  // Root skills install only SKILL.md; nested skills need every installable blob.
  const requiredPaths = folderPath
    ? [...blobs.keys()].filter(isInstallableSnapshotPath)
    : [skillMdPath];
  const snapshotPaths = new Set(files.map((file) => file.path));
  if (!requiredPaths.every((path) => snapshotPaths.has(path))) return false;

  // A complete snapshot can still lag behind the tree used for update tracking.
  // Compare every installed file's Git blob SHA, including files deleted upstream.
  return files.every((file) => {
    const sha = createHash('sha1')
      .update(`blob ${Buffer.byteLength(file.contents, 'utf8')}\0`)
      .update(file.contents, 'utf8')
      .digest('hex');
    return blobs.get(file.path) === sha;
  });
}

/** Why the repo tree could not be read, so the caller can tell the user what to fix. */
export type BlobFallbackReason = 'rate-limited' | 'tree-unavailable';

/** Passed to `onFallback`; an object so later fields do not change the callback signature. */
export interface BlobFallback {
  reason: BlobFallbackReason;
}

/**
 * Attempt to resolve skills from blob storage instead of cloning.
 *
 * Steps:
 *   1. Fetch repo tree from GitHub Trees API
 *   2. Discover SKILL.md paths from the tree
 *   3. Fetch SKILL.md content from raw.githubusercontent.com (for frontmatter/name)
 *   4. Compute slugs and fetch full snapshots from skills.sh download API
 *
 * Returns the resolved BlobSkills + tree data on success, or null on any failure
 * (the caller should fall back to git clone).
 *
 * @param ownerRepo - e.g., "vercel-labs/agent-skills"
 * @param options - subpath, skillFilter, ref, token. An explicit ref bypasses
 *   this ref-agnostic snapshot path and returns null for the caller's git fallback.
 *   `onFallback` is told why when the repo tree could not be read; the other null
 *   returns are expected outcomes (no skills, no match) and report nothing.
 */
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
  // Snapshot downloads are keyed only by owner, repository, and skill slug. They
  // are not bound to the requested ref, so using this path for an explicit ref
  // could install different bytes than the tree and frontmatter resolved below.
  // Return null to use the caller's existing git clone fallback instead.
  if (options.ref !== undefined) return null;
  if (!GITHUB_FULL_NAME.test(ownerRepo)) return null;

  // 1. Fetch the full repo tree. The blob path serves github.com repositories only,
  // so GH_HOST must not decide where the API request or its token goes.
  const tree = await fetchRepoTree(ownerRepo, options.ref, options.getToken, 'github.com');
  if (!tree) {
    options.onFallback?.({ reason: _rateLimitedThisSession ? 'rate-limited' : 'tree-unavailable' });
    return null;
  }

  // 2. Discover SKILL.md paths in the tree, including container dirs declared
  // in skills.sh.json. The tree tells us whether the file exists, so repos
  // without one cost no extra request.
  const extraContainers = await fetchSkillsShPaths(ownerRepo, tree, options.subpath);
  let skillMdPaths = findSkillMdPaths(tree, options.subpath, extraContainers);
  if (skillMdPaths.length === 0) return null;

  // 3. If a skill filter is set (owner/repo@skill-name), try to narrow down
  const source = ownerRepo.toLowerCase();
  let speculativeSlug: string | null = null;
  if (options.skillFilter) {
    const filterSlug = toSkillSlug(options.skillFilter);
    const filtered = skillMdPaths.filter((p) => {
      // Match by folder name — e.g., "skills/react-best-practices/SKILL.md"
      const parts = p.split('/');
      if (parts.length < 2) return false;
      const folderName = parts[parts.length - 2]!;
      return toSkillSlug(folderName) === filterSlug;
    });
    if (filtered.length > 0) {
      skillMdPaths = filtered;
      if (filtered.length === 1 && filterSlug) {
        speculativeSlug = filterSlug;
      }
    }
    // If no match by folder name, we'll try matching by frontmatter name below
  }

  // 4. Fetch SKILL.md content from raw.githubusercontent.com in parallel.
  // When a skillFilter narrowed to one folder, also speculatively start its
  // snapshot download right after kicking off the raw fetch so both overlap.
  const mdFetchPromises = skillMdPaths.map(async (mdPath) => {
    const content = await fetchRawContent(ownerRepo, tree.branch, mdPath);
    return { mdPath, content };
  });
  const speculativeDownloads = new Map<string, Promise<SkillDownloadResponse | null>>();
  if (speculativeSlug) {
    speculativeDownloads.set(speculativeSlug, fetchSkillDownload(source, speculativeSlug));
  }
  const mdFetches = await Promise.all(mdFetchPromises);

  // Parse frontmatter to get skill names
  const parsedSkills: Array<{
    mdPath: string;
    name: string;
    description: string;
    content: string;
    slug: string;
    metadata?: Record<string, unknown>;
  }> = [];

  for (const { mdPath, content } of mdFetches) {
    if (!content) continue;

    const { data } = parseFrontmatter(content);
    if (!data.name || !data.description) continue;
    if (typeof data.name !== 'string' || typeof data.description !== 'string') continue;

    // Skip internal skills unless explicitly requested
    if (isInternalSkill(data.metadata) && !options.includeInternal) continue;

    const safeName = sanitizeMetadata(data.name);
    const safeDescription = sanitizeMetadata(data.description);

    parsedSkills.push({
      mdPath,
      name: safeName,
      description: safeDescription,
      content,
      slug: toSkillSlug(safeName),
      metadata: data.metadata as Record<string, unknown> | undefined,
    });
  }

  if (parsedSkills.length === 0) return null;

  // Apply skill filter by name if not already filtered by folder name
  let filteredSkills = parsedSkills;
  if (options.skillFilter) {
    const filterSlug = toSkillSlug(options.skillFilter);
    const nameFiltered = parsedSkills.filter((s) => s.slug === filterSlug);
    if (nameFiltered.length > 0) {
      filteredSkills = nameFiltered;
    }
    // If still no match, let the caller fall back to clone where
    // filterSkills() does fuzzy matching
    if (filteredSkills.length === 0) return null;
  }

  // 5. Fetch full snapshots from skills.sh download API in parallel,
  // overlapped with resolving the tree's commit SHA.
  const downloadPromises = filteredSkills.map(async (skill) => {
    const download = await (speculativeDownloads.get(skill.slug) ??
      fetchSkillDownload(source, skill.slug));
    return { skill, download };
  });
  const commitPromise = fetchTreeCommit(ownerRepo, tree, options.getToken, 'github.com').catch(
    () => null
  );
  const downloads = await Promise.all(downloadPromises);

  // If ANY download failed, fall back to clone — we don't do partial blob installs
  const allSucceeded = downloads.every((d) => d.download !== null);
  if (!allSucceeded) return null;

  // 6. Convert to BlobSkill objects
  const blobSkills: BlobSkill[] = downloads.map(({ skill, download }) => {
    // Compute the folder path from the SKILL.md path (e.g., "skills/react-best-practices")
    const folderPath = getSkillFolderPath(skill.mdPath);

    // A root-level SKILL.md means the repository root is a skill entrypoint,
    // not that the entire repository is installable skill payload. Some cached
    // snapshots for root skills contain every repo file; installing those can
    // dump thousands of unrelated files into .agents/skills/<name>. Keep root
    // skills to their SKILL.md unless/until the skill spec gains an explicit
    // include list for supporting files.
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
      // BlobSkills don't have a disk path — set to empty string.
      // The installer uses the files array directly.
      path: '',
      rawContent: skill.content,
      metadata: skill.metadata,
      files,
      executables,
      // Hash locally rather than trusting download.hash, so the lock records the
      // same computedHash a clone install of this skill would.
      snapshotHash: computeSnapshotHash(files),
      repoPath: skill.mdPath,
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

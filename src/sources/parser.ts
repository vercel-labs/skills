import { AsyncLocalStorage } from 'async_hooks';
import { lstatSync } from 'fs';
import { isAbsolute, resolve, sep } from 'path';
import type { ParsedSource } from '../types.ts';
import { diagnostics } from '../diagnostics.ts';
import { getGitHubHost, isGitHubHost } from './github-host.ts';
import { isCommitSha } from './git.ts';

/**
 * Extract owner/repo (or group/subgroup/repo for GitLab) from a parsed source
 * for lockfile tracking and telemetry.
 * Returns null for local paths or unparseable sources.
 * Supports any Git host with an owner/repo URL structure, including GitLab subgroups.
 */
export function getOwnerRepo(parsed: ParsedSource): string | null {
  if (parsed.type === 'local' || parsed.type === 'download') {
    return null;
  }

  // Handle Git SSH URLs (e.g., git@gitlab.com:owner/repo.git, git@github.com:owner/repo.git)
  const sshMatch = parsed.url.match(/^git@[^:]+:(.+)$/);
  if (sshMatch) {
    let path = sshMatch[1]!;
    path = path.replace(/\.git$/, '');

    // Must have at least owner/repo (one slash)
    if (path.includes('/')) {
      return path;
    }
    return null;
  }

  // Handle ssh:// (e.g., ssh://git@host:7999/owner/repo.git) and HTTP(S) URLs
  if (!/^(ssh|https?):\/\//.test(parsed.url)) return null;

  try {
    // Get pathname, remove leading slash and trailing .git
    const path = new URL(parsed.url).pathname.slice(1).replace(/\.git$/, '');
    // Must have at least owner/repo (one slash)
    if (path.includes('/')) return path;
  } catch {
    // Invalid URL
  }

  return null;
}

/**
 * Extract owner and repo from an owner/repo string.
 * Returns null if the format is invalid.
 */
export function parseOwnerRepo(ownerRepo: string): { owner: string; repo: string } | null {
  const match = ownerRepo.match(/^([^/]+)\/([^/]+)$/);
  if (match) {
    return { owner: match[1]!, repo: match[2]! };
  }
  return null;
}

/** A GitHub `owner/repo`: the characters GitHub allows, never a `.` or `..` repo. */
export const GITHUB_FULL_NAME = /^[A-Za-z0-9-]+\/(?!\.\.?$)[A-Za-z0-9._-]+$/;

type GitHubRepoInfo = { private: boolean; fullName: string | null };

const REPO_INFO_CACHE_LIMIT = 128;
const repoInfoCacheStorage = new AsyncLocalStorage<Map<string, Promise<GitHubRepoInfo | null>>>();
const inFlightRepoInfo = new Map<string, Promise<GitHubRepoInfo | null>>();

/**
 * Scope GitHub repository visibility/rename memoization to a single CLI or API
 * operation so lookups never go stale across separate operations.
 */
export function withGitHubRepoInfoCache<T>(fn: () => Promise<T>): Promise<T> {
  return repoInfoCacheStorage.run(new Map(), fn);
}

async function loadGitHubRepoInfo(slug: string): Promise<GitHubRepoInfo | null> {
  // Loaded lazily: blob.ts imports this module. The anonymous request falls back
  // to GITHUB_TOKEN/GH_TOKEN or `gh api` when GitHub rate-limits this IP, so a
  // public repo is not reported as "unknown" (which skips install telemetry).
  const [{ fetchRepoInfo }, { getGitHubToken }] = await Promise.all([
    import('./blob.ts'),
    import('../lock/global.ts'),
  ]);
  return fetchRepoInfo(slug, getGitHubToken);
}

/**
 * Look up a GitHub.com repository. `fullName` is its canonical `owner/repo`:
 * GitHub follows renames and transfers. Returns null when the repo does not
 * exist, is not visible with the available credentials, or the API is unreachable.
 */
export function fetchGitHubRepoInfo(
  owner: string,
  repo: string,
  options?: { bypassCache?: boolean }
) {
  const slug = `${owner}/${repo}`;
  if (!GITHUB_FULL_NAME.test(slug)) return Promise.resolve(null);
  if (options?.bypassCache) return loadGitHubRepoInfo(slug);

  const key = slug.toLowerCase();
  const scopedCache = repoInfoCacheStorage.getStore();
  const cached = scopedCache?.get(key) ?? inFlightRepoInfo.get(key);
  if (cached) return cached;

  const promise = loadGitHubRepoInfo(slug);

  if (scopedCache) {
    scopedCache.set(key, promise);
    if (scopedCache.size > REPO_INFO_CACHE_LIMIT) {
      const oldestKey = scopedCache.keys().next().value;
      if (oldestKey) scopedCache.delete(oldestKey);
    }
    void promise.then((info) => {
      // Do not pin null results in the operation cache so transient HTTP or
      // network errors can retry.
      if (info === null && scopedCache.get(key) === promise) {
        scopedCache.delete(key);
      }
    });
  } else {
    inFlightRepoInfo.set(key, promise);
    void promise.finally(() => {
      if (inFlightRepoInfo.get(key) === promise) {
        inFlightRepoInfo.delete(key);
      }
    });
  }

  return promise;
}

/**
 * Check if a GitHub repository is private.
 * Returns true if private, false if public, null if unable to determine.
 * Only works for GitHub repositories (GitLab not supported).
 */
export async function isRepoPrivate(
  owner: string,
  repo: string,
  options?: { fresh?: boolean }
): Promise<boolean | null> {
  const info = await fetchGitHubRepoInfo(owner, repo, { bypassCache: options?.fresh });
  // If repo doesn't exist or we don't have access, we can't tell
  return info ? info.private : null;
}

/**
 * Point a GitHub.com source at its canonical `owner/repo`, keeping ref, subpath,
 * and skill filter. Returns `parsed` itself when there is nothing to change.
 */
export function withCanonicalGitHubRepo(
  parsed: ParsedSource,
  fullName: string | null | undefined
): ParsedSource {
  if (parsed.type !== 'github' || !fullName || getOwnerRepo(parsed) === fullName) return parsed;
  return { ...parsed, url: `https://github.com/${fullName}.git` };
}

/** The GitHub API lookup for a `github` source, or null for any other source. */
export function lookupGitHubRepo(parsed: ParsedSource) {
  if (parsed.type !== 'github') return Promise.resolve(null);
  const ownerRepo = parseOwnerRepo(getOwnerRepo(parsed) ?? '');
  if (!ownerRepo) return Promise.resolve(null);
  return fetchGitHubRepoInfo(ownerRepo.owner, ownerRepo.repo);
}

/**
 * Sanitizes a subpath to prevent path traversal attacks.
 * Rejects subpaths containing ".." segments that could escape the repository root.
 * Returns the sanitized subpath, or throws if the subpath is unsafe.
 */
export function sanitizeSubpath(subpath: string): string {
  // Normalize to forward slashes for consistent handling
  const normalized = subpath.replace(/\\/g, '/');

  // Check each segment for ".."
  const segments = normalized.split('/');
  for (const segment of segments) {
    if (segment === '..') {
      throw diagnostics.SKILLS_UNSAFE_SUBPATH({ subpath });
    }
  }

  return subpath;
}

/**
 * Azure Repos version query values: GBbranch, GTtag, GCcommit.
 * Bare values are treated as refs as-is.
 */
function azureReposVersionToRef(version: string | null): string | undefined {
  if (!version) {
    return undefined;
  }

  // GB = branch, GT = tag. GC (commit) is omitted because `git clone --branch`
  // cannot check out a SHA.
  const prefixed = /^(?:GB|GT)(.+)$/i.exec(version)?.[1];
  return prefixed || undefined;
}

/**
 * Parse Azure Repos HTTPS URLs (cloud and Server).
 * Marker is `/_git/{repo}` — the same path Azure DevOps uses for git clone,
 * on any host. Query `path` and `version` come from the web UI.
 */
function parseAzureReposSource(
  input: string,
  fragmentRef?: string,
  fragmentSkillFilter?: string
): ParsedSource | null {
  if (!input.startsWith('http://') && !input.startsWith('https://')) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return null;
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  const gitIndex = segments.indexOf('_git');
  if (gitIndex < 0 || gitIndex === segments.length - 1) {
    return null;
  }

  const repo = segments[gitIndex + 1]!.replace(/\.git$/, '');
  if (!repo) {
    return null;
  }

  const clonePath =
    '/' +
    [...segments.slice(0, gitIndex), '_git', repo]
      .map((segment) => {
        try {
          return encodeURIComponent(decodeURIComponent(segment));
        } catch {
          return encodeURIComponent(segment);
        }
      })
      .join('/');
  const cloneUrl = `${parsed.protocol}//${parsed.host}${clonePath}`;
  const ref = azureReposVersionToRef(parsed.searchParams.get('version')) || fragmentRef;
  const pathParam = parsed.searchParams.get('path');
  const subpath = pathParam ? sanitizeSubpath(pathParam.replace(/^\/+/, '')) : undefined;

  return {
    type: 'git',
    url: cloneUrl,
    ...(ref ? { ref } : {}),
    ...(subpath ? { subpath } : {}),
    ...(fragmentSkillFilter ? { skillFilter: fragmentSkillFilter } : {}),
  };
}

/** An http(s) URL split into parts. The query and fragment are dropped. */
interface WebUrl {
  /** `scheme://authority`, userinfo and port kept; `https` when the input has no scheme. */
  origin: string;
  /** Lowercase host with port, without userinfo. */
  host: string;
  /** Lowercase host without port or userinfo. */
  hostname: string;
  /**
   * Raw path segments, empty ones dropped. Unlike `new URL`, `.` and `..` stay
   * as-is, so `sanitizeSubpath` still sees them.
   */
  segments: string[];
}

function splitWebUrl(input: string, options: { requireScheme: boolean }): WebUrl | null {
  // Always matches: every part is optional.
  const [, scheme, authority, path] = input.match(/^(?:(https?):\/\/)?([^/?#]*)([^?#]*)/i)!;
  if (!authority || (options.requireScheme && !scheme)) {
    return null;
  }
  const host = authority.replace(/^[^@]*@/, '').toLowerCase();
  return {
    origin: `${scheme?.toLowerCase() ?? 'https'}://${authority}`,
    host,
    hostname: host.replace(/:\d*$/, ''),
    segments: path!.split('/').filter(Boolean),
  };
}

/** `input` split into parts when its host is exactly `host` or `www.{host}`, scheme optional. */
function webUrlOnHost(input: string, host: string): WebUrl | null {
  const url = splitWebUrl(input, { requireScheme: false });
  return url && (url.hostname === host || url.hostname === `www.${host}`) ? url : null;
}

/**
 * The ref and subpath in the path segments after a tree marker (`tree` on
 * GitHub, `-/tree` on GitLab). Segments are percent-decoded.
 */
function treeRefAndSubpath(segments: string[]): { ref: string; subpath?: string } {
  const [ref, ...subpath] = segments.map(decodePathPart);
  return {
    ref: ref!,
    ...(subpath.length > 0 ? { subpath: sanitizeSubpath(subpath.join('/')) } : {}),
  };
}

/**
 * A GitHub web URL (`/owner/repo[.git][/tree/ref[/subpath]]`) on github.com or
 * an Enterprise host. Other pages under the repo (`/blob/...`, `/issues`)
 * resolve to the repo itself.
 */
function parseGitHubWebUrl(
  url: WebUrl,
  type: 'github' | 'git',
  fragmentRef?: string,
  fragmentSkillFilter?: string
): ParsedSource | null {
  const [owner, rawRepo, marker, ...rest] = url.segments;
  const repo = rawRepo?.replace(/\.git$/, '');
  if (!owner || !repo) {
    return null;
  }
  const tree = marker === 'tree' && rest.length > 0 ? treeRefAndSubpath(rest) : undefined;
  const ref = tree?.ref ?? fragmentRef;
  return {
    type,
    url: `${type === 'github' ? 'https://github.com' : url.origin}/${owner}/${repo}.git`,
    ...(ref ? { ref } : {}),
    ...(tree?.subpath ? { subpath: tree.subpath } : {}),
    ...(fragmentSkillFilter ? { skillFilter: fragmentSkillFilter } : {}),
  };
}

/**
 * A GitLab web URL. GitLab puts every repo page after a `-` segment
 * (`/group/sub/repo/-/tree/ref/path`), which also ends the repo path, so
 * subgroups of any depth work. Returns null without `/-/tree/{ref}`, unless
 * `anyPage` is set (gitlab.com, where the host already says it is GitLab).
 */
function parseGitLabWebUrl(
  url: WebUrl,
  options: { anyPage: boolean },
  fragmentRef?: string,
  fragmentSkillFilter?: string
): ParsedSource | null {
  const dash = url.segments.indexOf('-');
  const repoSegments = dash < 0 ? url.segments : url.segments.slice(0, dash);
  const isTree = dash > 0 && url.segments[dash + 1] === 'tree' && url.segments.length > dash + 2;
  if (!isTree && !(options.anyPage && repoSegments.length >= 2)) {
    return null;
  }
  const tree = isTree ? treeRefAndSubpath(url.segments.slice(dash + 2)) : undefined;
  const ref = tree?.ref ?? fragmentRef;
  return {
    type: 'gitlab',
    url: `${url.origin}/${repoSegments.join('/').replace(/\.git$/, '')}.git`,
    ...(ref ? { ref } : {}),
    ...(tree?.subpath ? { subpath: tree.subpath } : {}),
    ...(fragmentSkillFilter ? { skillFilter: fragmentSkillFilter } : {}),
  };
}

/**
 * A GitHub or GitLab repo path embedded in a proxy/mirror URL path, e.g.
 * `/github.com/owner/repo` or `/https://github.com/owner/repo/tree/main/skill`.
 * `base` is everything up to and including the repo path, without `.git`.
 */
function matchMirroredRepoPath(
  pathname: string
): { base: string; ref?: string; subpath?: string } | null {
  const hostMatch = pathname.match(
    /^(\/(?:.*?\/)?(?:https?:\/\/?)?(?:www\.)?(github|gitlab)\.com)(\/.*)$/i
  );
  if (!hostMatch) {
    return null;
  }
  const [, prefix, kind, rest] = hostMatch;
  const repoMatch =
    kind!.toLowerCase() === 'github'
      ? rest!.match(/^(\/[^/]+\/[^/]+?)(?:\.git)?(?:\/tree\/([^/]+)(?:\/(.+?))?)?\/?$/)
      : rest!.match(
          /^(\/[^/]+(?:\/[^/]+)*?\/[^/]+?)(?:\.git)?(?:\/-\/tree\/([^/]+)(?:\/(.+?))?)?\/?$/
        );
  if (!repoMatch) {
    return null;
  }
  const [, repoPath, ref, subpath] = repoMatch;
  return { base: `${prefix}${repoPath}`, ref, subpath };
}

function decodePathPart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Parse a proxy or mirror URL that embeds a GitHub/GitLab repo in its path.
 * The result is a generic git source on the proxy host, never the upstream host.
 */
function parseMirroredRepoSource(
  input: string,
  fragmentRef?: string,
  fragmentSkillFilter?: string
): ParsedSource | null {
  if (!/^https?:\/\//i.test(input)) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return null;
  }

  const mirrored = matchMirroredRepoPath(parsed.pathname);
  if (!mirrored) {
    return null;
  }

  parsed.pathname = `${mirrored.base}.git`;
  parsed.search = '';
  parsed.hash = '';
  const ref = mirrored.ref ? decodePathPart(mirrored.ref) : fragmentRef;
  const subpath = mirrored.subpath ? sanitizeSubpath(decodePathPart(mirrored.subpath)) : undefined;

  return {
    type: 'git',
    url: parsed.toString(),
    ...(ref ? { ref } : {}),
    ...(subpath ? { subpath } : {}),
    ...(fragmentSkillFilter ? { skillFilter: fragmentSkillFilter } : {}),
  };
}

/**
 * Check if a string represents a local file system path
 */
function isLocalPath(input: string): boolean {
  return (
    isAbsolute(input) ||
    input.startsWith('./') ||
    input.startsWith('../') ||
    (sep === '\\' && (input.startsWith('.\\') || input.startsWith('..\\'))) ||
    input === '.' ||
    input === '..' ||
    // Windows absolute paths like C:\ or D:\
    /^[a-zA-Z]:[/\\]/.test(input)
  );
}

/**
 * Parse a source string into a structured format
 * Supports: local paths, GitHub URLs, GitLab URLs, Azure Repos URLs, GitHub shorthand, well-known URLs,
 * hosted download URLs, and direct git URLs
 */
// Source aliases: map common shorthand to canonical source
const SOURCE_ALIASES: Record<string, string> = {
  'coinbase/agentWallet': 'coinbase/agentic-wallet-skills',
  'vercel-labs/vercel-skills': 'vercel-labs/agent-skills',
};

interface FragmentRefResult {
  inputWithoutFragment: string;
  ref?: string;
  skillFilter?: string;
}

function decodeFragmentValue(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function looksLikeGitSource(input: string): boolean {
  if (input.startsWith('github:') || input.startsWith('gitlab:') || input.startsWith('git@')) {
    return true;
  }

  if (/^ssh:\/\/.+\.git(?:$|[/?])/i.test(input)) {
    return true;
  }

  if (input.startsWith('http://') || input.startsWith('https://')) {
    try {
      const parsed = new URL(input);
      const pathname = parsed.pathname;

      // Only treat GitHub fragments as refs for repo/tree URLs.
      if (isGitHubHost(parsed.host)) {
        return /^\/[^/]+\/[^/]+(?:\.git)?(?:\/tree\/[^/]+(?:\/.*)?)?\/?$/.test(pathname);
      }

      // Only treat gitlab.com fragments as refs for repo/tree URLs.
      if (parsed.hostname === 'gitlab.com') {
        return /^\/.+?\/[^/]+(?:\.git)?(?:\/-\/tree\/[^/]+(?:\/.*)?)?\/?$/.test(pathname);
      }

      // Self-hosted GitLab tree URLs have the same distinctive /-/tree/ marker.
      if (/^\/.+?\/-\/tree\/[^/]+(?:\/.*)?$/.test(pathname)) {
        return true;
      }

      if (matchMirroredRepoPath(pathname)) {
        return true;
      }

      // Azure Repos clone and web URLs use /_git/{repo} on any host
      // (dev.azure.com, *.visualstudio.com, Azure DevOps Server).
      const azureSegments = pathname.split('/').filter(Boolean);
      const azureGitIndex = azureSegments.indexOf('_git');
      if (azureGitIndex >= 0 && azureGitIndex < azureSegments.length - 1) {
        return true;
      }
    } catch {
      // Fall through to generic checks below.
    }
  }

  if (/^https?:\/\/.+\.git(?:$|[/?])/i.test(input)) {
    return true;
  }

  return (
    !input.includes(':') &&
    !input.startsWith('.') &&
    !input.startsWith('/') &&
    /^([^/]+)\/([^/]+)(?:\/(.+)|@(.+))?$/.test(input)
  );
}

function parseFragmentRef(input: string): FragmentRefResult {
  const hashIndex = input.indexOf('#');
  if (hashIndex < 0) {
    return { inputWithoutFragment: input };
  }

  const inputWithoutFragment = input.slice(0, hashIndex);
  const fragment = input.slice(hashIndex + 1);

  // Treat URL fragments as git refs only for git-like sources.
  // This avoids changing behavior for generic well-known URLs.
  if (!fragment || !looksLikeGitSource(inputWithoutFragment)) {
    return { inputWithoutFragment: input };
  }

  const atIndex = fragment.indexOf('@');
  if (atIndex === -1) {
    return {
      inputWithoutFragment,
      ref: decodeFragmentValue(fragment),
    };
  }

  const ref = fragment.slice(0, atIndex);
  const skillFilter = fragment.slice(atIndex + 1);
  return {
    inputWithoutFragment,
    ref: ref ? decodeFragmentValue(ref) : undefined,
    skillFilter: skillFilter ? decodeFragmentValue(skillFilter) : undefined,
  };
}

/**
 * `owner/repo@name` selects a skill. A version tag (`v1.2.3`, `1.2.3`, `v1.2`,
 * with optional prerelease/build metadata) or a full commit SHA in that
 * position is a checkout pin, the same as `owner/repo#ref`. A single number
 * such as `v2` is ambiguous and stays a skill name. Branch pins use `#ref`.
 */
function isVersionPin(value: string): boolean {
  return (
    /^v?\d+(?:\.\d+)+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(value) || isCommitSha(value)
  );
}

function appendFragmentRef(input: string, ref?: string, skillFilter?: string): string {
  if (!ref && !skillFilter) {
    return input;
  }
  return `${input}#${ref ? encodeURIComponent(ref) : ''}${skillFilter ? `@${encodeURIComponent(skillFilter)}` : ''}`;
}

function isHostedArtifactUrl(input: string): boolean {
  try {
    const parsed = new URL(input);
    const host = parsed.hostname.toLowerCase();

    if (
      host === 'raw.githubusercontent.com' ||
      host === 'codeload.github.com' ||
      host === 'objects.githubusercontent.com'
    ) {
      return true;
    }

    if (host === 'github.com') {
      return /^\/[^/]+\/[^/]+\/(?:archive\/|raw\/|releases\/(?:download\/|latest\/download\/))/.test(
        parsed.pathname
      );
    }

    if (host === 'gitlab.com') {
      return /\/-\/(?:archive|raw)\//.test(parsed.pathname);
    }

    return false;
  } catch {
    return false;
  }
}

/**
 * `githubHost` pins `owner/repo` shorthand to a host regardless of GH_HOST,
 * for inputs known to come from github.com (e.g. a public lock entry).
 */
export function parseSource(
  input: string,
  options: { githubHost?: string; cwd?: string } = {}
): ParsedSource {
  // Local path: absolute, relative, or current directory
  if (isLocalPath(input)) {
    const resolvedPath = resolve(options.cwd ?? process.cwd(), input);
    // Return local type even if path doesn't exist - we'll handle validation in main flow
    return {
      type: 'local',
      url: resolvedPath, // Store resolved path in url for consistency
      localPath: resolvedPath,
    };
  }

  const {
    inputWithoutFragment,
    ref: fragmentRef,
    skillFilter: fragmentSkillFilter,
  } = parseFragmentRef(input);
  input = inputWithoutFragment;

  // Resolve source aliases before parsing
  const alias = SOURCE_ALIASES[input];
  if (alias) {
    input = alias;
  }

  // Prefix shorthand: github:owner/repo -> owner/repo (handled by existing shorthand logic)
  // Also supports github:owner/repo/subpath and github:owner/repo@skill
  const githubPrefixMatch = input.match(/^github:(.+)$/);
  if (githubPrefixMatch) {
    return parseSource(appendFragmentRef(githubPrefixMatch[1]!, fragmentRef, fragmentSkillFilter));
  }

  // Prefix shorthand: gitlab:owner/repo -> https://gitlab.com/owner/repo
  const gitlabPrefixMatch = input.match(/^gitlab:(.+)$/);
  if (gitlabPrefixMatch) {
    return parseSource(
      appendFragmentRef(
        `https://gitlab.com/${gitlabPrefixMatch[1]!}`,
        fragmentRef,
        fragmentSkillFilter
      )
    );
  }

  // Hosted raw files and archive/release assets must be downloaded directly,
  // not normalized to their parent repository and cloned.
  if (isHostedArtifactUrl(input)) {
    return {
      type: 'download',
      url: input,
    };
  }

  // Explicit GitHub Enterprise URL. Use generic git handling for cloning and
  // updates because the GitHub.com API/blob fast paths target the public host.
  const enterpriseUrl = splitWebUrl(input, { requireScheme: true });
  if (enterpriseUrl && enterpriseUrl.host !== 'github.com' && isGitHubHost(enterpriseUrl.host)) {
    const enterprise = parseGitHubWebUrl(enterpriseUrl, 'git', fragmentRef, fragmentSkillFilter);
    if (enterprise) {
      return enterprise;
    }
  }

  // GitHub SSH URL with branch: git@github.com:owner/repo/tree/branch[/path/to/skill]
  const githubSshTreeMatch = input.match(
    /^git@([^:]+):([^/]+)\/([^/]+?)(?:\.git)?\/tree\/([^/]+)(?:\/(.+))?$/
  );
  if (githubSshTreeMatch && isGitHubHost(githubSshTreeMatch[1]!)) {
    const [, host, owner, repo, ref, subpath] = githubSshTreeMatch;
    return {
      type: 'git',
      url: `git@${host}:${owner}/${repo}.git`,
      ref,
      ...(subpath ? { subpath: sanitizeSubpath(subpath) } : {}),
      ...(fragmentSkillFilter ? { skillFilter: fragmentSkillFilter } : {}),
    };
  }

  // GitHub.com URLs. Only match when github.com is the host, so proxy and
  // mirror URLs that embed github.com in their path keep their own host (#2079).
  // Web URLs are split by hand rather than with `new URL`, which would drop
  // `..` segments before `sanitizeSubpath` sees them, and the query and
  // fragment are ignored (the GitLab UI adds `?ref_type=heads`, #2122).
  const githubUrl = webUrlOnHost(input, 'github.com');
  const github =
    githubUrl && parseGitHubWebUrl(githubUrl, 'github', fragmentRef, fragmentSkillFilter);
  if (github) {
    return github;
  }

  // GitLab URLs. Any host with a `/-/tree/{ref}` path, which is unique to
  // GitLab; on gitlab.com, any repo URL.
  const gitlabComUrl = webUrlOnHost(input, 'gitlab.com');
  const gitlabUrl = gitlabComUrl
    ? { ...gitlabComUrl, origin: 'https://gitlab.com' }
    : splitWebUrl(input, { requireScheme: true });
  const gitlab =
    gitlabUrl &&
    parseGitLabWebUrl(gitlabUrl, { anyPage: !!gitlabComUrl }, fragmentRef, fragmentSkillFilter);
  if (gitlab) {
    return gitlab;
  }

  // Proxy or mirror of a GitHub/GitLab repo, e.g. https://gh-proxy.org/github.com/owner/repo.
  // Keep the proxy host so the clone goes through it (#2079).
  const mirrored = parseMirroredRepoSource(input, fragmentRef, fragmentSkillFilter);
  if (mirrored) {
    return mirrored;
  }

  // Azure Repos (any host): https://dev.azure.com/org/project/_git/repo
  // Also Azure DevOps Server: https://server[/tfs]/{collection}/{project}/_git/{repo}
  const azureRepos = parseAzureReposSource(input, fragmentRef, fragmentSkillFilter);
  if (azureRepos) {
    return azureRepos;
  }

  // GitHub shorthand: owner/repo, owner/repo/path/to/skill, or owner/repo@skill-name
  // Exclude paths that start with . or / to avoid matching local paths
  // GH_HOST selects a GitHub Enterprise host for shorthand inputs. Enterprise
  // sources use the generic git path because GitHub.com API optimizations do
  // not apply to them.
  const githubHost = options.githubHost ?? getGitHubHost();
  const shorthandSourceType = githubHost === 'github.com' ? 'github' : 'git';

  // First check for @skill syntax: owner/repo@skill-name.
  // A release tag or full SHA (`owner/repo@v1.2.3`) is a checkout pin, not a
  // skill name. Otherwise the tag is printed as a filter and the install
  // uses the default branch (#2526).
  const atSkillMatch = input.match(/^([^/]+)\/([^/@]+)@(.+)$/);
  if (atSkillMatch && !input.includes(':') && !input.startsWith('.') && !input.startsWith('/')) {
    const [, owner, repo, skillFilter] = atSkillMatch;
    if (!fragmentRef && !fragmentSkillFilter && isVersionPin(skillFilter!)) {
      return {
        type: shorthandSourceType,
        url: `https://${githubHost}/${owner}/${repo}.git`,
        ref: skillFilter,
      };
    }
    return {
      type: shorthandSourceType,
      url: `https://${githubHost}/${owner}/${repo}.git`,
      ...(fragmentRef ? { ref: fragmentRef } : {}),
      skillFilter: fragmentSkillFilter || skillFilter,
    };
  }

  const shorthandMatch = input.match(/^([^/]+)\/([^/]+)(?:\/(.+?))?\/?$/);
  if (shorthandMatch && !input.includes(':') && !input.startsWith('.') && !input.startsWith('/')) {
    const [, owner, repo, subpath] = shorthandMatch;
    return {
      type: shorthandSourceType,
      url: `https://${githubHost}/${owner}/${repo}.git`,
      ...(fragmentRef ? { ref: fragmentRef } : {}),
      subpath: subpath ? sanitizeSubpath(subpath) : subpath,
      ...(fragmentSkillFilter ? { skillFilter: fragmentSkillFilter } : {}),
    };
  }

  // Well-known skills: arbitrary HTTP(S) URLs that aren't GitHub/GitLab.
  // These are also valid direct download URLs: callers should try well-known
  // discovery first, then fall back to downloading the URL as a SKILL.md or archive.
  if (isWellKnownUrl(input)) {
    return {
      type: 'well-known',
      url: input,
    };
  }

  // Bare domain (e.g. "openagreements.org", "skills.example.com:8443"): route to
  // well-known over HTTPS unless a matching local entry or "<input>.git" exists in cwd.
  if (isBareDomain(input) && !hasExistingLocalTarget(input, options.cwd)) {
    return {
      type: 'well-known',
      url: `https://${input}`,
    };
  }

  // Fallback: treat as direct git URL
  return {
    type: 'git',
    url: input,
    ...(fragmentRef ? { ref: fragmentRef } : {}),
    ...(fragmentSkillFilter ? { skillFilter: fragmentSkillFilter } : {}),
  };
}

function hasExistingLocalTarget(input: string, cwd = process.cwd()): boolean {
  return [input, `${input}.git`].some((name) => {
    try {
      lstatSync(resolve(cwd, name));
      return true;
    } catch {
      return false;
    }
  });
}

function isBareDomain(input: string): boolean {
  return (
    !/\.git$/i.test(input) &&
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.(?:[a-z]{2,}|xn--[a-z0-9-]{2,})(?::\d+)?$/i.test(
      input
    ) &&
    isWellKnownUrl(`https://${input}`)
  );
}

/** An HTTP pack can select a skill for `add` with a `#@name` fragment. */
export function parseAddSource(input: string): ParsedSource {
  const selector = input.match(/^(https?:\/\/[^#]+)#@(.*)$/s);
  if (selector) {
    const source = parseSource(selector[1]!);
    if (source.type === 'well-known') {
      const skillFilter = decodeFragmentValue(selector[2]!);
      if (!skillFilter.trim() || /[\p{Cc}\u2028\u2029]/u.test(skillFilter)) {
        throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
          option: '#@skill',
          expected: 'a nonempty skill selector without control characters or line breaks',
        });
      }
      return { ...source, skillFilter };
    }
  }
  return parseSource(input);
}

/**
 * Check if a URL could be a well-known skills endpoint.
 * Must be HTTP(S) and not a known git host (GitHub, GitLab).
 * Also excludes URLs that look like git repos (.git suffix).
 */
function isWellKnownUrl(input: string): boolean {
  if (!input.startsWith('http://') && !input.startsWith('https://')) {
    return false;
  }

  try {
    const parsed = new URL(input);

    // Exclude known git hosts that have their own handling
    const excludedHosts = ['github.com', 'gitlab.com', 'raw.githubusercontent.com'];
    if (excludedHosts.includes(parsed.hostname)) {
      return false;
    }

    // Don't match URLs that look like git repos (should be handled by git type)
    if (input.endsWith('.git')) {
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

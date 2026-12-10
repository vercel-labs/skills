import { AsyncLocalStorage } from 'async_hooks';
import { lstatSync } from 'fs';
import { isAbsolute, resolve, sep } from 'path';
import type { ParsedSource } from '../types.ts';
import { diagnostics } from '../diagnostics.ts';
import type { GitHubRepoInfo } from './blob.ts';
import { getGitHubHost, isGitHubHost } from './github-host.ts';
import { isCommitSha } from './git.ts';

/** A GitHub `owner/repo`: the characters GitHub allows, never a `.` or `..` repo. */
export const GITHUB_FULL_NAME = /^[A-Za-z0-9-]+\/(?!\.\.?$)[A-Za-z0-9._-]+$/;

const SOURCE_ALIASES: Record<string, string> = {
  'coinbase/agentWallet': 'coinbase/agentic-wallet-skills',
  'vercel-labs/vercel-skills': 'vercel-labs/agent-skills',
};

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

function tryParseUrl(input: string): URL | null {
  try {
    return new URL(input);
  } catch {
    return null;
  }
}

function decodePercentEncoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function buildParsedSource(
  type: ParsedSource['type'],
  url: string,
  ref?: string,
  subpath?: string,
  skillFilter?: string
): ParsedSource {
  return {
    type,
    url,
    ...(ref ? { ref } : {}),
    ...(subpath ? { subpath } : {}),
    ...(skillFilter ? { skillFilter } : {}),
  };
}

/**
 * Extract owner/repo (or group/subgroup/repo for GitLab) from a parsed source
 * for lockfile tracking and telemetry. Returns null for local/download sources.
 */
export function getOwnerRepo(parsed: ParsedSource): string | null {
  if (parsed.type === 'local' || parsed.type === 'download') return null;

  const sshMatch = parsed.url.match(/^git@[^:]+:(.+)$/);
  const path = sshMatch
    ? sshMatch[1]!.replace(/\.git$/, '')
    : /^(ssh|https?):\/\//.test(parsed.url)
      ? tryParseUrl(parsed.url)
          ?.pathname.slice(1)
          .replace(/\.git$/, '')
      : null;
  return path?.includes('/') ? path : null;
}

export function parseOwnerRepo(ownerRepo: string): { owner: string; repo: string } | null {
  const match = ownerRepo.match(/^([^/]+)\/([^/]+)$/);
  return match ? { owner: match[1]!, repo: match[2]! } : null;
}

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
 * Look up a GitHub.com repository. `fullName` is its canonical `owner/repo`
 * (GitHub follows renames and transfers). Returns null when the repo does not
 * exist, is not visible with the available credentials, or the API is unreachable.
 */
export function fetchGitHubRepoInfo(owner: string, repo: string, options?: { fresh?: boolean }) {
  const slug = `${owner}/${repo}`;
  if (!GITHUB_FULL_NAME.test(slug)) return Promise.resolve(null);
  if (options?.fresh) return loadGitHubRepoInfo(slug);

  const key = slug.toLowerCase();
  const scopedCache = repoInfoCacheStorage.getStore();
  const cached = scopedCache?.get(key) ?? inFlightRepoInfo.get(key);
  if (cached) return cached;

  const promise = loadGitHubRepoInfo(slug);
  const cache = scopedCache ?? inFlightRepoInfo;
  cache.set(key, promise);

  const evict = () => {
    if (cache.get(key) === promise) cache.delete(key);
  };
  // Outside a cache scope, only deduplicate in-flight requests. Inside one,
  // still evict null results so transient HTTP or network errors can retry.
  void promise.then(scopedCache ? (info) => info === null && evict() : evict, evict);

  return promise;
}

/**
 * Check if a GitHub repository is private.
 * Returns true if private, false if public, null if unable to determine.
 */
export async function isRepoPrivate(
  owner: string,
  repo: string,
  options?: { fresh?: boolean }
): Promise<boolean | null> {
  return (await fetchGitHubRepoInfo(owner, repo, options))?.private ?? null;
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
  const ownerRepo = parsed.type === 'github' ? parseOwnerRepo(getOwnerRepo(parsed) ?? '') : null;
  return ownerRepo ? fetchGitHubRepoInfo(ownerRepo.owner, ownerRepo.repo) : Promise.resolve(null);
}

/** Reject subpaths containing ".." segments that could escape the repository root. */
export function sanitizeSubpath(subpath: string): string {
  if (subpath.replace(/\\/g, '/').split('/').includes('..')) {
    throw diagnostics.SKILLS_UNSAFE_SUBPATH({ subpath });
  }
  return subpath;
}

function splitWebUrl(input: string, requireScheme: boolean): WebUrl | null {
  const [, scheme, authority, path] = input.match(/^(?:(https?):\/\/)?([^/?#]*)([^?#]*)/i)!;
  if (!authority || (requireScheme && !scheme)) return null;
  const host = authority.replace(/^[^@]*@/, '').toLowerCase();
  return {
    origin: `${scheme?.toLowerCase() ?? 'https'}://${authority}`,
    host,
    hostname: host.replace(/:\d*$/, ''),
    segments: path!.split('/').filter(Boolean),
  };
}

/** `input` split into parts when its host is `host` or `www.{host}`, scheme optional. */
function webUrlOnHost(input: string, host: string): WebUrl | null {
  const url = splitWebUrl(input, false);
  return url && (url.hostname === host || url.hostname === `www.${host}`) ? url : null;
}

function treeRefAndSubpath(segments: string[]): { ref: string; subpath?: string } {
  const [ref, ...subpathParts] = segments.map(decodePercentEncoded);
  return {
    ref: ref!,
    subpath: subpathParts.length > 0 ? sanitizeSubpath(subpathParts.join('/')) : undefined,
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
  if (!owner || !repo) return null;
  const tree = marker === 'tree' && rest.length > 0 ? treeRefAndSubpath(rest) : undefined;
  const origin = type === 'github' ? 'https://github.com' : url.origin;
  return buildParsedSource(
    type,
    `${origin}/${owner}/${repo}.git`,
    tree?.ref ?? fragmentRef,
    tree?.subpath,
    fragmentSkillFilter
  );
}

/**
 * A GitLab web URL (`/group/sub/repo/-/tree/ref/path`). Subgroups of any depth
 * work because GitLab ends the repo path at `-`. Returns null without `/-/tree/{ref}`,
 * unless `anyPage` is set (gitlab.com).
 */
function parseGitLabWebUrl(
  url: WebUrl,
  anyPage: boolean,
  fragmentRef?: string,
  fragmentSkillFilter?: string
): ParsedSource | null {
  const dashIndex = url.segments.indexOf('-');
  const repoSegments = dashIndex < 0 ? url.segments : url.segments.slice(0, dashIndex);
  const isTree =
    dashIndex > 0 && url.segments[dashIndex + 1] === 'tree' && url.segments.length > dashIndex + 2;
  if (!isTree && !(anyPage && repoSegments.length >= 2)) return null;

  const tree = isTree ? treeRefAndSubpath(url.segments.slice(dashIndex + 2)) : undefined;
  const repoPath = repoSegments.join('/').replace(/\.git$/, '');
  return buildParsedSource(
    'gitlab',
    `${url.origin}/${repoPath}.git`,
    tree?.ref ?? fragmentRef,
    tree?.subpath,
    fragmentSkillFilter
  );
}

function normalizedHostname(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/^www\./, '');
}

/** Public Gitea/Forgejo hosts whose bare `owner/repo` pages are repo pages, not packs. */
function isGiteaHost(hostname: string): boolean {
  const host = normalizedHostname(hostname);
  return host === 'codeberg.org' || host.startsWith('gitea.');
}

/**
 * Whether a path segment names the namespace of the ref that follows it.
 *
 * Gitea/Forgejo tree and typed raw URLs put an explicit kind before the ref
 * (`/src/branch/main/...`, `/raw/tag/v1/...`, `/src/commit/{sha}/...`), unlike
 * GitHub/GitLab tree URLs where the segment after `tree` already is the ref.
 * `commit` is accepted as a pinned full SHA; resolving it to a checkout is
 * the clone layer's job, not this check's. Returning false only means "not
 * the typed form" — legacy raw URLs carry an untyped ref instead, and the
 * artifact check handles those separately.
 */
function isGiteaRefKind(segment: string | undefined): segment is 'branch' | 'tag' | 'commit' {
  return segment === 'branch' || segment === 'tag' || segment === 'commit';
}

/**
 * Index of the first `src/{branch,tag,commit}/{ref}` marker, or -1.
 *
 * The scan starts at segment 2 because at least `owner/repo` must precede the
 * marker; anything earlier is part of a reverse-proxy prefix, and the marker
 * still ends the repository path wherever it appears after that. The loop
 * bound requires a ref segment after the kind, so a trailing `src/branch`
 * without a ref counts as no marker. Callers pass raw `splitWebUrl` segments
 * (fragment detection may pass normalized-path segments instead), so `..`
 * stays visible to `treeRefAndSubpath`'s validation downstream. Only the
 * position is reported here — ref and subpath come from `treeRefAndSubpath`.
 */
function findGiteaTreeIndex(segments: string[]): number {
  for (let i = 2; i < segments.length - 2; i++) {
    if (segments[i] === 'src' && isGiteaRefKind(segments[i + 1])) return i;
  }
  return -1;
}

/**
 * Whether raw path segments (from `splitWebUrl`, so `..` stays visible) name a
 * Gitea/Forgejo hosted artifact under a repository path:
 * `/archive/{ref}.{zip,tar.gz,tgz}` (ref may contain slashes),
 * `/raw/{branch,tag,commit}/{ref}/...` or legacy `/raw/{ref}/...`, or
 * `/releases/(latest/)?download/...`. A `src/{branch,tag,commit}/` tree
 * segment earlier in the path makes a later `archive` a subpath, not a download.
 */
function isGiteaArtifactPath(segments: string[]): boolean {
  // A trailing `.git` segment is an explicit clone URL, even when a proxy
  // prefix contains route-like segments such as `src/branch` or `raw`.
  if (/\.git$/i.test(segments.at(-1) ?? '')) return false;
  for (let i = 2; i < segments.length; i++) {
    const kind = segments[i + 1];
    if (segments[i] === 'src' && isGiteaRefKind(kind)) {
      return false;
    }
    if (
      segments[i] === 'archive' &&
      segments.length > i + 1 &&
      /\.(?:zip|tar\.gz|tgz)$/i.test(segments.at(-1) ?? '')
    ) {
      return true;
    }
    if (segments[i] === 'raw') {
      const typed = isGiteaRefKind(kind);
      if (typed && segments.length > i + 3) return true;
      // Legacy raw URLs carry no kind keyword: /raw/{ref-with-slashes}/{file}.
      if (!typed && segments.length >= i + 3) return true;
    }
    if (segments[i] === 'releases') {
      if (kind === 'download' && segments.length >= i + 4) return true;
      if (kind === 'latest' && segments[i + 2] === 'download' && segments.length >= i + 4) {
        return true;
      }
    }
  }
  return false;
}

/**
 * A Gitea/Forgejo web URL (`/owner/repo/src/{branch,tag,commit}/{ref}[/subpath]`).
 * The `src` marker ends the repo path, so subgroups and reverse-proxy prefixes
 * work. Bare `owner/repo` pages resolve on known Gitea/Forgejo hosts.
 * `bareMode` widens this for the explicit `gitea:` prefix: `'repo'` (no host
 * given) accepts exactly `owner/repo`; `'complete'` (host given) accepts the
 * complete repository path behind a proxy prefix.
 */
function parseGiteaWebUrl(
  url: WebUrl,
  bareMode: 'none' | 'repo' | 'complete',
  fragmentRef?: string,
  fragmentSkillFilter?: string
): ParsedSource | null {
  const endsWithGit = /\.git$/i.test(url.segments.at(-1) ?? '');
  // Codeberg always uses the fixed owner/repo layout (no proxy prefixes).
  const fixedLayout = normalizedHostname(url.hostname) === 'codeberg.org';
  // Precedence: a tree marker at segment 2 on a fixed-layout host wins even
  // when the ref/subpath ends in `.git`; otherwise a trailing `.git` is an
  // explicit clone URL for the complete path, and route markers inside a
  // proxy prefix must not reinterpret it as a tree URL.
  let srcIndex = findGiteaTreeIndex(url.segments);
  if (endsWithGit && (!fixedLayout || srcIndex !== 2)) srcIndex = -1;
  const isTree = srcIndex >= 2;
  // An explicit prefix must not silently turn a malformed tree path into a repo,
  // unless the path is a complete `.git` repository path that merely contains
  // a `src` segment (e.g. behind a proxy prefix).
  const hasSrcMarker = url.segments.some((segment, i) => i >= 2 && segment === 'src');
  if (!isTree && bareMode !== 'none' && hasSrcMarker && !(bareMode === 'complete' && endsWithGit)) {
    return null;
  }

  const knownHost = isGiteaHost(url.hostname);
  const isBareRepo =
    !isTree &&
    url.segments.length >= 2 &&
    ((bareMode === 'none' && knownHost) ||
      bareMode === 'complete' ||
      (bareMode === 'repo' && url.segments.length === 2));
  if (!isTree && !isBareRepo) return null;

  const tree = isTree ? treeRefAndSubpath(url.segments.slice(srcIndex + 2)) : undefined;
  // A `.git` clone URL names the complete repository path (proxy prefixes
  // included); other pages on a known host resolve by their first two segments.
  const repoSegments = isTree
    ? url.segments.slice(0, srcIndex)
    : endsWithGit || bareMode === 'complete'
      ? url.segments
      : url.segments.slice(0, 2);
  const repoPath = repoSegments.join('/').replace(/\.git$/i, '');
  return buildParsedSource(
    'git',
    `${url.origin}/${repoPath}.git`,
    tree?.ref ?? fragmentRef,
    tree?.subpath,
    fragmentSkillFilter
  );
}

/**
 * Match a GitHub or GitLab repo path embedded in a proxy/mirror URL path, e.g.
 * `/github.com/owner/repo` or `/https://github.com/owner/repo/tree/main/skill`.
 */
function matchMirroredRepoPath(
  pathname: string
): { base: string; ref?: string; subpath?: string } | null {
  const hostMatch = pathname.match(
    /^(\/(?:.*?\/)?(?:https?:\/\/?)?(?:www\.)?(github|gitlab)\.com)(\/.*)$/i
  );
  if (!hostMatch) return null;

  const [, prefix, kind, rest] = hostMatch;
  const repoMatch =
    kind!.toLowerCase() === 'github'
      ? rest!.match(/^(\/[^/]+\/[^/]+?)(?:\.git)?(?:\/tree\/([^/]+)(?:\/(.+?))?)?\/?$/)
      : rest!.match(
          /^(\/[^/]+(?:\/[^/]+)*?\/[^/]+?)(?:\.git)?(?:\/-\/tree\/([^/]+)(?:\/(.+?))?)?\/?$/
        );
  if (!repoMatch) return null;

  const [, repoPath, ref, subpath] = repoMatch;
  return { base: `${prefix}${repoPath}`, ref, subpath };
}

/**
 * Parse a proxy or mirror URL that embeds a GitHub/GitLab repo in its path.
 * Keeps the proxy host so the clone goes through it (#2079).
 */
function parseMirroredRepoSource(
  input: string,
  fragmentRef?: string,
  fragmentSkillFilter?: string
): ParsedSource | null {
  const parsed = /^https?:\/\//i.test(input) ? tryParseUrl(input) : null;
  const mirrored = parsed && matchMirroredRepoPath(parsed.pathname);
  if (!parsed || !mirrored) return null;

  parsed.pathname = `${mirrored.base}.git`;
  parsed.search = '';
  parsed.hash = '';
  const ref = mirrored.ref ? decodePercentEncoded(mirrored.ref) : fragmentRef;
  const subpath = mirrored.subpath
    ? sanitizeSubpath(decodePercentEncoded(mirrored.subpath))
    : undefined;
  return buildParsedSource('git', parsed.toString(), ref, subpath, fragmentSkillFilter);
}

/**
 * Parse Azure Repos HTTPS URLs (cloud and Server), identified by `/_git/{repo}`.
 * Query `version` supports GB (branch) and GT (tag); GC (commit) is omitted
 * because `git clone --branch` cannot check out a SHA.
 */
function parseAzureReposSource(
  input: string,
  fragmentRef?: string,
  fragmentSkillFilter?: string
): ParsedSource | null {
  const parsed = /^https?:\/\//.test(input) ? tryParseUrl(input) : null;
  if (!parsed) return null;

  const segments = parsed.pathname.split('/').filter(Boolean);
  const gitIndex = segments.indexOf('_git');
  const repo =
    gitIndex >= 0 && gitIndex < segments.length - 1
      ? segments[gitIndex + 1]!.replace(/\.git$/, '')
      : '';
  if (!repo) return null;

  const clonePath =
    '/' +
    [...segments.slice(0, gitIndex), '_git', repo]
      .map((segment) => encodeURIComponent(decodePercentEncoded(segment)))
      .join('/');
  const versionRef = /^(?:GB|GT)(.+)$/i.exec(parsed.searchParams.get('version') ?? '')?.[1];
  const pathParam = parsed.searchParams.get('path');
  const subpath = pathParam ? sanitizeSubpath(pathParam.replace(/^\/+/, '')) : undefined;
  return buildParsedSource(
    'git',
    `${parsed.protocol}//${parsed.host}${clonePath}`,
    versionRef || fragmentRef,
    subpath,
    fragmentSkillFilter
  );
}

function isLocalPath(input: string): boolean {
  return (
    isAbsolute(input) ||
    /^(?:\.\.?$|\.\.?\/|[a-zA-Z]:[/\\])/.test(input) ||
    (sep === '\\' && /^\.\.?\\/.test(input))
  );
}

function looksLikeGitSource(input: string): boolean {
  if (/^(?:github:|gitlab:|gitea:|git@|(?:ssh|https?):\/\/.+\.git(?:$|[/?]))/i.test(input))
    return true;
  if (/^https?:\/\//.test(input)) {
    const parsed = tryParseUrl(input);
    if (parsed) {
      const { pathname } = parsed;
      if (isGitHubHost(parsed.host)) {
        return /^\/[^/]+\/[^/]+(?:\.git)?(?:\/tree\/[^/]+(?:\/.*)?)?\/?$/.test(pathname);
      }
      if (parsed.hostname === 'gitlab.com') {
        return /^\/.+?\/[^/]+(?:\.git)?(?:\/-\/tree\/[^/]+(?:\/.*)?)?\/?$/.test(pathname);
      }
      if (isGiteaHost(parsed.hostname)) {
        const rawSegments =
          splitWebUrl(input, false)?.segments ?? pathname.split('/').filter(Boolean);
        return /^\/[^/]+\/[^/]+/.test(pathname) && !isGiteaArtifactPath(rawSegments);
      }
      if (
        /^\/.+?\/-\/tree\/[^/]+(?:\/.*)?$/.test(pathname) ||
        findGiteaTreeIndex(pathname.split('/').filter(Boolean)) >= 2 ||
        matchMirroredRepoPath(pathname)
      ) {
        return true;
      }
      const segments = pathname.split('/').filter(Boolean);
      const gitIndex = segments.indexOf('_git');
      if (gitIndex >= 0 && gitIndex < segments.length - 1) return true;
    }
  }
  return (
    !input.includes(':') &&
    !/^[./]/.test(input) &&
    /^([^/]+)\/([^/]+)(?:\/(.+)|@(.+))?$/.test(input)
  );
}

function parseFragmentRef(input: string): {
  inputWithoutFragment: string;
  ref?: string;
  skillFilter?: string;
} {
  const hashIndex = input.indexOf('#');
  if (hashIndex < 0) return { inputWithoutFragment: input };

  const inputWithoutFragment = input.slice(0, hashIndex);
  const fragment = input.slice(hashIndex + 1);
  // Treat URL fragments as git refs only for git-like sources so generic well-known URLs are unchanged.
  if (!fragment || !looksLikeGitSource(inputWithoutFragment)) {
    return { inputWithoutFragment: input };
  }

  const atIndex = fragment.indexOf('@');
  if (atIndex < 0) return { inputWithoutFragment, ref: decodePercentEncoded(fragment) };

  const ref = fragment.slice(0, atIndex);
  const skillFilter = fragment.slice(atIndex + 1);
  return {
    inputWithoutFragment,
    ref: ref ? decodePercentEncoded(ref) : undefined,
    skillFilter: skillFilter ? decodePercentEncoded(skillFilter) : undefined,
  };
}

/**
 * `owner/repo@name` selects a skill, except a version tag (`v1.2.3`, `1.2.3`, `v1.2`)
 * or full commit SHA in that position acts as a checkout pin (`owner/repo#ref`).
 * A single number like `v2` is ambiguous and stays a skill name (#2526).
 */
function isVersionPin(value: string): boolean {
  return (
    /^v?\d+(?:\.\d+)+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(value) || isCommitSha(value)
  );
}

function isHostedArtifactUrl(input: string): boolean {
  const parsed = tryParseUrl(input);
  if (!parsed) return false;
  const host = parsed.hostname.toLowerCase();
  if (
    ['raw.githubusercontent.com', 'codeload.github.com', 'objects.githubusercontent.com'].includes(
      host
    )
  ) {
    return true;
  }
  if (host === 'github.com') {
    return /^\/[^/]+\/[^/]+\/(?:archive\/|raw\/|releases\/(?:download\/|latest\/download\/))/.test(
      parsed.pathname
    );
  }
  if (isGiteaHost(host)) {
    // Raw segments keep `..` visible so tree-path validation can reject it.
    const web = splitWebUrl(input, true);
    return !!web && isGiteaArtifactPath(web.segments);
  }
  return host === 'gitlab.com' && /\/-\/(?:archive|raw)\//.test(parsed.pathname);
}

function isWellKnownUrl(input: string): boolean {
  if (!/^https?:\/\//.test(input) || input.endsWith('.git')) return false;
  const parsed = tryParseUrl(input);
  return (
    !!parsed && !['github.com', 'gitlab.com', 'raw.githubusercontent.com'].includes(parsed.hostname)
  );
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

function hasExistingLocalTarget(input: string, cwd = process.cwd()): boolean {
  return [input, `${input}.git`].some((candidateName) => {
    try {
      lstatSync(resolve(cwd, candidateName));
      return true;
    } catch {
      return false;
    }
  });
}

/**
 * Parse a source string into a structured format.
 * `githubHost` pins `owner/repo` shorthand to a host regardless of GH_HOST,
 * for inputs known to come from github.com (e.g. a public lock entry).
 */
export function parseSource(
  input: string,
  options: { githubHost?: string; cwd?: string } = {}
): ParsedSource {
  if (isLocalPath(input)) {
    const localPath = resolve(options.cwd ?? process.cwd(), input);
    return { type: 'local', url: localPath, localPath };
  }

  const {
    inputWithoutFragment,
    ref: fragmentRef,
    skillFilter: fragmentSkillFilter,
  } = parseFragmentRef(input);
  input = SOURCE_ALIASES[inputWithoutFragment] ?? inputWithoutFragment;

  if (/^gitea:/i.test(input)) {
    const rest = input.slice(input.indexOf(':') + 1);
    const invalid = () =>
      diagnostics.SKILLS_INVALID_OPTION_VALUE({
        option: 'gitea:',
        expected:
          'a repository such as gitea:owner/repo, gitea:git.example.com/owner/repo, or ' +
          'gitea:git.example.com/owner/repo/src/branch/main/skills/my-skill',
      });
    if (!rest || /\s/.test(rest)) throw invalid();
    const hasScheme = /^https?:\/\//i.test(rest);
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rest) && !hasScheme) throw invalid();

    const authority = hasScheme ? rest : rest.split('/')[0]!;
    const hasExplicitHost = hasScheme || authority.includes('.') || authority.includes(':');
    const candidateText = hasScheme
      ? rest
      : `https://${hasExplicitHost ? rest : `gitea.com/${rest}`}`;
    const candidate = splitWebUrl(candidateText, true);
    if (candidate && isGiteaArtifactPath(candidate.segments)) {
      const fragment =
        !fragmentRef && !fragmentSkillFilter
          ? ''
          : `#${fragmentRef ? encodeURIComponent(fragmentRef) : ''}${fragmentSkillFilter ? `@${encodeURIComponent(fragmentSkillFilter)}` : ''}`;
      return { type: 'download', url: `${candidateText}${fragment}` };
    }

    const parsed =
      candidate &&
      parseGiteaWebUrl(
        candidate,
        hasExplicitHost ? 'complete' : 'repo',
        fragmentRef,
        fragmentSkillFilter
      );
    if (!parsed) throw invalid();
    return parsed;
  }

  const prefixMatch = input.match(/^(github|gitlab):(.+)$/);
  if (prefixMatch) {
    const expanded =
      prefixMatch[1] === 'gitlab' ? `https://gitlab.com/${prefixMatch[2]}` : prefixMatch[2]!;
    const fragment =
      !fragmentRef && !fragmentSkillFilter
        ? ''
        : `#${fragmentRef ? encodeURIComponent(fragmentRef) : ''}${fragmentSkillFilter ? `@${encodeURIComponent(fragmentSkillFilter)}` : ''}`;
    return parseSource(`${expanded}${fragment}`);
  }

  // Hosted raw files and archive/release assets must be downloaded directly,
  // not normalized to their parent repository and cloned.
  if (isHostedArtifactUrl(input)) {
    return { type: 'download', url: input };
  }

  // Explicit GitHub Enterprise URL: use generic git handling because GitHub.com
  // API/blob fast paths target the public host.
  const enterpriseUrl = splitWebUrl(input, true);
  if (enterpriseUrl && enterpriseUrl.host !== 'github.com' && isGitHubHost(enterpriseUrl.host)) {
    const enterprise = parseGitHubWebUrl(enterpriseUrl, 'git', fragmentRef, fragmentSkillFilter);
    if (enterprise) return enterprise;
  }

  const sshTreeMatch = input.match(
    /^git@([^:]+):([^/]+)\/([^/]+?)(?:\.git)?\/tree\/([^/]+)(?:\/(.+))?$/
  );
  if (sshTreeMatch && isGitHubHost(sshTreeMatch[1]!)) {
    const [, host, owner, repo, ref, subpath] = sshTreeMatch;
    return buildParsedSource(
      'git',
      `git@${host}:${owner}/${repo}.git`,
      ref,
      subpath ? sanitizeSubpath(subpath) : undefined,
      fragmentSkillFilter
    );
  }

  // Web URLs are split by hand rather than with `new URL`, which would drop `..`
  // segments before `sanitizeSubpath` sees them, and query/fragment are ignored
  // (e.g. GitLab `?ref_type=heads`, #2122).
  const githubUrl = webUrlOnHost(input, 'github.com');
  const gitlabComUrl = webUrlOnHost(input, 'gitlab.com');
  const gitlabUrl = gitlabComUrl
    ? { ...gitlabComUrl, origin: 'https://gitlab.com' }
    : splitWebUrl(input, true);
  const giteaUrl = splitWebUrl(input, false);
  const giteaSource =
    giteaUrl &&
    (/^https?:\/\//i.test(input) || isGiteaHost(giteaUrl.hostname)) &&
    parseGiteaWebUrl(giteaUrl, 'none', fragmentRef, fragmentSkillFilter);
  const matchedUrl =
    (githubUrl && parseGitHubWebUrl(githubUrl, 'github', fragmentRef, fragmentSkillFilter)) ||
    (gitlabUrl && parseGitLabWebUrl(gitlabUrl, !!gitlabComUrl, fragmentRef, fragmentSkillFilter)) ||
    giteaSource ||
    parseMirroredRepoSource(input, fragmentRef, fragmentSkillFilter) ||
    parseAzureReposSource(input, fragmentRef, fragmentSkillFilter);
  if (matchedUrl) return matchedUrl;

  // GitHub shorthand (owner/repo, owner/repo/subpath, owner/repo@skill).
  // Enterprise shorthand uses generic `git` since GitHub.com API optimizations don't apply.
  const githubHost = options.githubHost ?? getGitHubHost();
  const shorthandType = githubHost === 'github.com' ? 'github' : 'git';
  if (!input.includes(':') && !/^[./]/.test(input)) {
    const atSkillMatch = input.match(/^([^/]+)\/([^/@]+)@(.+)$/);
    if (atSkillMatch) {
      const [, owner, repo, skillOrPin] = atSkillMatch;
      const url = `https://${githubHost}/${owner}/${repo}.git`;
      if (!fragmentRef && !fragmentSkillFilter && isVersionPin(skillOrPin!)) {
        return { type: shorthandType, url, ref: skillOrPin };
      }
      return buildParsedSource(
        shorthandType,
        url,
        fragmentRef,
        undefined,
        fragmentSkillFilter || skillOrPin
      );
    }

    const shorthandMatch = input.match(/^([^/]+)\/([^/]+)(?:\/(.+?))?\/?$/);
    if (shorthandMatch) {
      const [, owner, repo, subpath] = shorthandMatch;
      return {
        type: shorthandType,
        url: `https://${githubHost}/${owner}/${repo}.git`,
        ...(fragmentRef ? { ref: fragmentRef } : {}),
        subpath: subpath ? sanitizeSubpath(subpath) : subpath,
        ...(fragmentSkillFilter ? { skillFilter: fragmentSkillFilter } : {}),
      };
    }
  }

  // Well-known skills: arbitrary HTTP(S) URLs that aren't GitHub/GitLab.
  // Callers try well-known discovery first, then fall back to direct download.
  if (isWellKnownUrl(input)) {
    return { type: 'well-known', url: input };
  }

  // Bare domain (e.g. "openagreements.org"): route to well-known over HTTPS
  // unless a matching local entry or "<input>.git" exists in cwd.
  if (isBareDomain(input) && !hasExistingLocalTarget(input, options.cwd)) {
    return { type: 'well-known', url: `https://${input}` };
  }

  return buildParsedSource('git', input, fragmentRef, undefined, fragmentSkillFilter);
}

/** An HTTP pack can select a skill for `add` with a `#@name` fragment. */
export function parseAddSource(input: string): ParsedSource {
  const selectorMatch = input.match(/^(https?:\/\/[^#]+)#@(.*)$/s);
  if (selectorMatch) {
    const source = parseSource(selectorMatch[1]!);
    if (source.type === 'well-known') {
      const skillFilter = decodePercentEncoded(selectorMatch[2]!);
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

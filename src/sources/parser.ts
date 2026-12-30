import { AsyncLocalStorage } from 'async_hooks';
import { lstatSync } from 'fs';
import { isAbsolute, resolve, sep } from 'path';
import type { ParsedSource } from '../types.ts';
import { diagnostics } from '../diagnostics.ts';
import type { GitHubRepoInfo } from './blob.ts';
import { getGitHubHost, isGitHubHost } from './github-host.ts';
import { isCommitSha, listRemoteRefNames } from './git.ts';

/** A GitHub `owner/repo`: the characters GitHub allows, never a `.` or `..` repo. */
export const GITHUB_FULL_NAME = /^[A-Za-z0-9-]+\/(?!\.\.?$)[A-Za-z0-9._-]+$/;

const SOURCE_ALIASES: Record<string, string> = {
  'coinbase/agentWallet': 'coinbase/agentic-wallet-skills',
  'vercel-labs/vercel-skills': 'vercel-labs/agent-skills',
};

interface WebUrl {
  /** `scheme://authority`, userinfo and port kept; `https` when the input has no scheme. */
  origin: string;
  /** Lowercase host with port, without userinfo. */
  host: string;
  /** Lowercase host without port or userinfo. */
  hostname: string;
  /** Raw non-empty path segments (keeps `.` and `..` for `sanitizeSubpath`). */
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

/** Extract `owner/repo` (or GitLab `group/.../repo`), or `null` for local/download sources. */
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

/** Scope GitHub repo-info memoization to one operation. */
export function withGitHubRepoInfoCache<T>(fn: () => Promise<T>): Promise<T> {
  return repoInfoCacheStorage.run(new Map(), fn);
}

async function loadGitHubRepoInfo(slug: string): Promise<GitHubRepoInfo | null> {
  // Dynamic import breaks circular dep with blob.ts; rate-limited calls fall back to auth so public repos stay identifiable.
  const [{ fetchRepoInfo }, { getGitHubToken }] = await Promise.all([
    import('./blob.ts'),
    import('../lock/global.ts'),
  ]);
  return fetchRepoInfo(slug, getGitHubToken);
}

/** Fetch GitHub.com visibility and canonical `owner/repo` (follows renames/transfers); `null` on error or inaccessible repo. */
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
  // Deduplicate in-flight calls; evict null results so transient failures can retry.
  void promise.then(
    scopedCache ? (info) => (info === null || info.private === null) && evict() : evict,
    evict
  );

  return promise;
}

/** Returns `true` if private, `false` if public, `null` if unknown. */
export async function isRepoPrivate(
  owner: string,
  repo: string,
  options?: { fresh?: boolean }
): Promise<boolean | null> {
  return (await fetchGitHubRepoInfo(owner, repo, options))?.private ?? null;
}

/** Rewrite a GitHub.com source to its canonical `owner/repo`, keeping ref/subpath/filter. */
export function withCanonicalGitHubRepo(
  parsed: ParsedSource,
  fullName: string | null | undefined
): ParsedSource {
  if (parsed.type !== 'github' || !fullName || getOwnerRepo(parsed) === fullName) return parsed;
  return { ...parsed, url: `https://github.com/${fullName}.git` };
}

export function lookupGitHubRepo(parsed: ParsedSource) {
  const ownerRepo = parsed.type === 'github' ? parseOwnerRepo(getOwnerRepo(parsed) ?? '') : null;
  return ownerRepo ? fetchGitHubRepoInfo(ownerRepo.owner, ownerRepo.repo) : Promise.resolve(null);
}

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

/** Decoded `/tree/` path segments of a GitHub or GitLab web URL, or `null` for any other input. */
function webTreePath(input: string): string[] | null {
  const { inputWithoutFragment } = parseFragmentRef(input);
  const segments = splitWebUrl(inputWithoutFragment, false)?.segments ?? [];
  const dashIndex = segments.indexOf('-');
  const treeStart =
    dashIndex > 0 && segments[dashIndex + 1] === 'tree'
      ? dashIndex + 2
      : segments[2] === 'tree'
        ? 3
        : -1;
  return treeStart < 0 ? null : segments.slice(treeStart).map(decodePercentEncoded);
}

/** Split a tree path into the longest leading run of segments that names a branch or tag, and the subpath after it. */
export function pickTreeRef(
  segments: readonly string[],
  refNames: ReadonlySet<string>
): { ref: string; subpath?: string } | null {
  for (let count = segments.length; count >= 1; count--) {
    const ref = segments.slice(0, count).join('/');
    if (!refNames.has(ref)) continue;
    const subpathParts = segments.slice(count);
    return {
      ref,
      ...(subpathParts.length > 0 && { subpath: sanitizeSubpath(subpathParts.join('/')) }),
    };
  }
  return null;
}

/**
 * Resolve a web tree URL whose ref may contain slashes (`/tree/feature/login/skills`) by matching
 * the tree path against the remote's branch and tag names. Keeps the first-segment guess when the
 * remote cannot be read or no name matches.
 */
export async function resolveTreeRef(input: string, source: ParsedSource): Promise<ParsedSource> {
  if (!['github', 'gitlab', 'git'].includes(source.type)) return source;
  const treePath = webTreePath(input);
  // Only an ambiguous tree path, and only when the parsed ref is the first-segment guess.
  if (!treePath || treePath.length < 2 || source.ref !== treePath[0]) return source;
  const refNames = await listRemoteRefNames(source.url);
  const picked = refNames && pickTreeRef(treePath, refNames);
  return picked ? { ...source, ref: picked.ref, subpath: picked.subpath } : source;
}

/** Parse GitHub web URLs (`/owner/repo[/tree/ref[/subpath]]`); other repo pages resolve to the repo. */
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

/** Parse GitLab web URLs with nested subgroups ending at `-`; requires `/-/tree/{ref}` unless `anyPage` is set. */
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

/** Match GitHub/GitLab repo paths embedded in a proxy/mirror URL. */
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

/** Parse proxy/mirror URL keeping the proxy host for cloning (#2079). */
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

/** Parse Azure Repos `/_git/{repo}` URLs; supports GB (branch) and GT (tag), skips GC (commit SHA). */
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
  if (/^(?:github:|gitlab:|git@|ssh:\/\/|https?:\/\/.+\.git(?:$|[/?]))/i.test(input)) return true;
  // scp-like SSH with any user, e.g. `org-123@github.com:owner/repo.git`.
  if (/^[^@/:]+@[^/:]+:/.test(input)) return true;
  if (/^https?:\/\//.test(input)) {
    const parsed = tryParseUrl(input);
    if (parsed) {
      const { pathname } = parsed;
      if (isGitHubHost(parsed.host) || parsed.hostname === 'www.github.com') {
        return /^\/[^/]+\/[^/]+(?:\.git)?(?:\/tree\/[^/]+(?:\/.*)?)?\/?$/.test(pathname);
      }
      if (parsed.hostname === 'gitlab.com' || parsed.hostname === 'www.gitlab.com') {
        return /^\/.+?\/[^/]+(?:\.git)?(?:\/-\/tree\/[^/]+(?:\/.*)?)?\/?$/.test(pathname);
      }
      if (/^\/.+?\/-\/tree\/[^/]+(?:\/.*)?$/.test(pathname) || matchMirroredRepoPath(pathname)) {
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
    /^([^/]+)\/([^/]+)(?:\/(.*)|@(.+))?$/.test(input)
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
  // Parse `#ref` fragments for git-like sources only.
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

/** Whether a GitHub repository-root web URL uses its fragment as a ref. */
export function hasGitHubRootFragmentRef(input: string): boolean {
  const { inputWithoutFragment, ref } = parseFragmentRef(input);
  const url = webUrlOnHost(inputWithoutFragment, 'github.com');
  return !!ref && !!url && url.segments.length === 2 && !/\.git$/i.test(url.segments[1]!);
}

export function mayHaveUnencodedRefSlash(input: string): boolean {
  const { inputWithoutFragment } = parseFragmentRef(input);
  const { url, ref, subpath } = parseSource(inputWithoutFragment);
  if (!/^https?:/i.test(url) || !ref || !subpath || ref.includes('/') || isCommitSha(ref)) {
    return false;
  }
  const segments = splitWebUrl(inputWithoutFragment, false)?.segments ?? [];
  return segments.some(
    (segment, index) =>
      segment === 'tree' && decodePercentEncoded(segments[index + 1] ?? '') === ref
  );
}

/** Treat semver tags (`v1.2`, `1.2.3`) or full SHAs after `@` as ref pins; `v2` stays a skill name (#2526). */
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
  if (host === 'github.com' || host === 'www.github.com') {
    return /^\/[^/]+\/[^/]+\/(?:archive\/|raw\/|releases\/(?:download\/|latest\/download\/))/.test(
      parsed.pathname
    );
  }
  return (
    (host === 'gitlab.com' || host === 'www.gitlab.com') &&
    /\/-\/(?:archive|raw)\//.test(parsed.pathname)
  );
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

/** Parse a source string. `githubHost` pins shorthand regardless of `GH_HOST`. */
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

  const prefixMatch = input.match(/^(github|gitlab):(.+)$/);
  if (prefixMatch) {
    const expanded =
      prefixMatch[1] === 'gitlab' ? `https://gitlab.com/${prefixMatch[2]}` : prefixMatch[2]!;
    const fragment =
      !fragmentRef && !fragmentSkillFilter
        ? ''
        : `#${fragmentRef ? encodeURIComponent(fragmentRef) : ''}${fragmentSkillFilter ? `@${encodeURIComponent(fragmentSkillFilter)}` : ''}`;
    return parseSource(`${expanded}${fragment}`, options);
  }

  // Download hosted raw files and release archives instead of cloning their parent repo.
  if (isHostedArtifactUrl(input)) {
    return { type: 'download', url: input };
  }

  // Route GitHub Enterprise URLs to generic `git` (API/blob fast paths target github.com).
  const enterpriseUrl = splitWebUrl(input, true);
  if (enterpriseUrl && enterpriseUrl.host !== 'github.com' && isGitHubHost(enterpriseUrl.host)) {
    const enterprise = parseGitHubWebUrl(enterpriseUrl, 'git', fragmentRef, fragmentSkillFilter);
    if (enterprise) return enterprise;
  }

  const sshTreeMatch = input.match(/^git@([^:]+):([^/]+)\/([^/]+?)(?:\.git)?\/tree\/([^/].*)$/);
  if (sshTreeMatch && isGitHubHost(sshTreeMatch[1]!)) {
    const [, host, owner, repo, treePath] = sshTreeMatch;
    const { ref, subpath } = treeRefAndSubpath(treePath!.split('/').filter(Boolean));
    return buildParsedSource(
      'git',
      `git@${host}:${owner}/${repo}.git`,
      ref,
      subpath,
      fragmentSkillFilter
    );
  }

  // Web URLs are split by hand rather than with `new URL`, which would drop `..`
  // segments before `sanitizeSubpath` sees them. Queries are ignored, and a
  // fragment ref is used only when the path does not provide a ref.
  const githubUrl = webUrlOnHost(input, 'github.com');
  const gitlabComUrl = webUrlOnHost(input, 'gitlab.com');
  const gitlabUrl = gitlabComUrl
    ? { ...gitlabComUrl, origin: 'https://gitlab.com' }
    : splitWebUrl(input, true);
  const matchedUrl =
    (githubUrl && parseGitHubWebUrl(githubUrl, 'github', fragmentRef, fragmentSkillFilter)) ||
    (gitlabUrl && parseGitLabWebUrl(gitlabUrl, !!gitlabComUrl, fragmentRef, fragmentSkillFilter)) ||
    parseMirroredRepoSource(input, fragmentRef, fragmentSkillFilter) ||
    parseAzureReposSource(input, fragmentRef, fragmentSkillFilter);
  if (matchedUrl) return matchedUrl;

  // GitHub shorthand (Enterprise falls back to generic `git`).
  const githubHost = options.githubHost ?? getGitHubHost();
  const shorthandType = githubHost === 'github.com' ? 'github' : 'git';
  if (!input.includes(':') && !/^[./]/.test(input)) {
    const atSkillMatch = input.match(/^([^/]+)\/([^/@]+?)(?:\.git)?@(.+)$/);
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

    const shorthandMatch = input.match(/^([^/]+)\/([^/]+?)(?:\.git)?(?:\/(.+?))?\/?$/);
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

  // Arbitrary HTTP(S) URLs: callers try well-known discovery, then direct download.
  if (isWellKnownUrl(input)) {
    return { type: 'well-known', url: input };
  }

  // Bare domain: route to HTTPS well-known unless a local path or `<input>.git` exists.
  if (isBareDomain(input) && !hasExistingLocalTarget(input, options.cwd)) {
    return { type: 'well-known', url: `https://${input}` };
  }

  return buildParsedSource('git', input, fragmentRef, undefined, fragmentSkillFilter);
}

export function parseAddSource(input: string): ParsedSource {
  const selectorMatch = input.match(/^([^#]+)#@(.*)$/s);
  if (
    selectorMatch &&
    (/^https?:\/\//.test(input) ||
      (isBareDomain(selectorMatch[1]!) && !hasExistingLocalTarget(input)))
  ) {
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

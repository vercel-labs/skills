import { simpleGit } from 'simple-git';
import { parseEnv } from '@simple-git/argv-parser';
import { join, normalize, resolve, sep } from 'path';
import { existsSync } from 'fs';
import { mkdtemp, mkdir, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { diagnostics, warn } from '../diagnostics.ts';
import { sanitizeMetadata } from '../skills/sanitize.ts';
import { isGitHubHost } from './github-host.ts';
import { markClone, unmarkClone } from './clone-marker.ts';
import { gitEnvForOtherRepo, NO_REPO_EXECUTABLES, parseGitConfigParameters } from './git-env.ts';

const DEFAULT_CLONE_TIMEOUT_MS = 300_000; // 5 minutes
const NETWORK_GIT_PROTOCOLS = 'https:http:ssh:git';
// Top-level clones keep `file` so explicit local sources and user Git config
// (e.g. `url.<base>.insteadOf` pointing at a local mirror) keep working.
// Submodules get it only on explicit caller opt-in and `gh` never does: an
// untrusted repository must not be able to clone local repositories through
// `.gitmodules`.
const TOP_LEVEL_GIT_PROTOCOLS = `${NETWORK_GIT_PROTOCOLS}:file`;
const CLONE_TIMEOUT_MS = (() => {
  const parsed = Number.parseInt(process.env.SKILLS_CLONE_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_CLONE_TIMEOUT_MS;
})();
const execFileAsync = promisify(execFile);

const GIT_CONFIG_OVERRIDES = [
  'filter.lfs.required=false',
  'filter.lfs.smudge=',
  'filter.lfs.clean=',
  'filter.lfs.process=',
  'core.longpaths=true',
  'submodule.recurse=false',
  ...NO_REPO_EXECUTABLES,
] as const;

const SAFE_GIT_CONFIG_ARGS = GIT_CONFIG_OVERRIDES.flatMap((entry) => ['-c', entry]);
const REMOTE_GIT_URL_RE = /^(?:https?:\/\/|ssh:\/\/|git@)/i;

interface GitHubRepoInfo {
  owner: string;
  repo: string;
  slug: string;
  sshUrl: string;
}

const removeDirQuietly = (dir: string) => rm(dir, { recursive: true, force: true }).catch(() => {});

async function resetTempDir(dir: string): Promise<void> {
  await removeDirQuietly(dir);
  await mkdir(dir, { recursive: true });
}

function execGitInRepo(
  repoDir: string,
  args: string[],
  extraEnv?: NodeJS.ProcessEnv
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    execFile(
      'git',
      ['-C', repoDir, ...args],
      {
        encoding: 'utf8',
        timeout: CLONE_TIMEOUT_MS,
        env: { ...gitEnvForOtherRepo(), GIT_OPTIONAL_LOCKS: '0', ...extraEnv },
      },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      }
    );
  });
}

/**
 * Whether a ref is a full 40-character Git commit SHA.
 *
 * Used only to decide whether the commit-SHA fetch fallback is worth attempting
 * after a `--branch` clone fails. `--branch` is always tried first, so any real
 * branch or tag (even a hex-looking name) resolves before this fallback runs.
 */
export function isCommitSha(ref: string): boolean {
  return /^[0-9a-f]{40}$/i.test(ref);
}

/**
 * Whether a clone or fetch error means the requested ref does not exist as a
 * branch or tag (`git clone --branch <sha>` fails this way).
 *
 * Covers the git client and `upload-pack` messages across hosts:
 *   - `clone --branch <ref>`            -> "Remote branch <ref> not found in upstream origin"
 *   - GitHub shorthand fetch path       -> "couldn't find remote ref <ref>"
 *   - server-side fetch by SHA rejected -> "upload-pack: not our ref <ref>"
 */
export function isMissingRefError(message: string): boolean {
  return /Remote branch .* not found in upstream origin|couldn't find remote ref|upload-pack: not our ref/i.test(
    message
  );
}

export function isGitHubSsoAuthError(message: string): boolean {
  return /saml sso|enforced sso|enabled or enforced saml|re-authorize the oauth application/i.test(
    message
  );
}

function isAuthFailure(message: string): boolean {
  return (
    /Authentication failed|could not read Username|Permission denied|Repository not found|requested URL returned error: 403/.test(
      message
    ) || isGitHubSsoAuthError(message)
  );
}

/**
 * Reject clone URLs and refs that Git could parse as options or that carry
 * control characters. Clone arguments also get a `--` separator; this check is
 * the second layer and fails early with a clear error.
 */
function assertSafeGitArg(value: string, label: 'URL' | 'ref', url: string): void {
  if (!value || value.startsWith('-') || /[\u0000-\u001f\u007f]/.test(value)) {
    throw diagnostics.SKILLS_GIT_CLONE_FAILED({ url, detail: `Refusing unsafe git ${label}` });
  }
}

/** GitHub owners cannot start with `-`, and repo names cannot be `.` or `..`. */
function makeGitHubRepoInfo(host: string, owner: string, repo: string): GitHubRepoInfo | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(owner) || !/^(?!\.\.?$)[A-Za-z0-9._-]+$/.test(repo)) {
    return null;
  }
  return {
    owner,
    repo,
    slug: `${owner}/${repo}`,
    sshUrl: `git@${host}:${owner}/${repo}.git`,
  };
}

export function parseGitHubRepoUrl(url: string): GitHubRepoInfo | null {
  const sshMatch = url.match(/^git@([^:]+):([^/]+)\/([^/]+?)(?:\.git)?$/i);
  if (sshMatch && isGitHubHost(sshMatch[1]!)) {
    return makeGitHubRepoInfo(sshMatch[1]!, sshMatch[2]!, sshMatch[3]!);
  }
  try {
    const parsed = new URL(url);
    if (!isGitHubHost(parsed.host)) return null;
    const match = parsed.pathname.match(/^\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
    return match ? makeGitHubRepoInfo(parsed.host, match[1]!, match[2]!) : null;
  } catch {
    return null;
  }
}

export function isGitHubHttpsCloneUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && isGitHubHost(parsed.host);
  } catch {
    return false;
  }
}

function createGitClient(extraEnv?: NodeJS.ProcessEnv) {
  const env: NodeJS.ProcessEnv = {
    ...gitEnvForOtherRepo(),
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: NETWORK_GIT_PROTOCOLS,
    // When git-lfs IS installed, tell it not to download LFS content during checkout (#952).
    GIT_LFS_SKIP_SMUDGE: '1',
    // isMissingRefError and isAuthFailure match git's English messages. A translated git
    // (e.g. LANG=de_DE.UTF-8) would skip the commit-SHA and auth fallbacks, so force
    // untranslated output. LC_ALL=C also overrides LANGUAGE and LC_MESSAGES (#2505).
    LC_ALL: 'C',
    ...extraEnv,
  };

  const parsedEnv = parseEnv(env, process.env);

  return simpleGit({
    timeout: { block: CLONE_TIMEOUT_MS },
    // 1. When git-lfs is NOT installed, GIT_LFS_SKIP_SMUDGE has no effect: git sees
    //    `filter=lfs` in .gitattributes, tries to run `git-lfs filter-process`, and aborts
    //    checkout. Overriding filter.lfs.* disables the filter for this clone (skills are
    //    plain text, never LFS-tracked). See heygen-com/hyperframes#407.
    // 2. Windows checks paths against MAX_PATH (260 chars) unless `core.longpaths=true`
    //    reaches every command writing the working tree (both clone and FETCH_HEAD checkout).
    //    See vercel-labs/skills#2613.
    config: [...GIT_CONFIG_OVERRIDES],
    // simple-git v4.1+ emits SIMPLE_GIT_UNLISTED_CONFIG warnings for config keys outside
    // SAFE_CONFIG_KEYS unless listed in allowConfig or covered by an unsafe flag.
    // Allow our hard-coded `filter.lfs.required` and `submodule.recurse` overrides,
    // plus any concrete config keys inherited from the caller's own sanitized environment
    // (GIT_CONFIG_KEY_*).
    allowConfig: [
      'filter.lfs.required',
      'submodule.recurse',
      ...parsedEnv.config.write.map(({ key }) => key).filter((key) => !key.includes('*')),
    ],
    // simple-git v4 strips/rejects Git-related env vars (GIT_*, PAGER, SSH_ASKPASS, ...)
    // unless listed in allowEnvironment. Allow every variable we pass so the caller's
    // inherited environment (credentials, proxies, SSH, config) reaches git unchanged.
    allowEnvironment: Object.keys(env),
    // simple-git rejects Git options and env vars that can run commands. Only the flags
    // below are enabled, and each is needed for a value that is hard-coded here or
    // inherited from the caller's own environment; clone URLs and refs are validated and
    // follow `--`, so they can never reach these options:
    //   Filter: the hard-coded `filter.lfs.*` overrides above.
    //   HooksPath, FsMonitor: the hard-coded `NO_REPO_EXECUTABLES` overrides above.
    //   SshCommand: the hard-coded GIT_SSH_COMMAND SSH fallback.
    //   AskPass, Editor, Pager, GitProxy, CredentialHelper, ConfigEnvCount, ConfigPaths:
    //     inherited environment (credentials, proxies, etc.).
    //   UrlRewrite, ProtocolOverride: caller-controlled GIT_CONFIG_* values such as
    //     `url.<base>.insteadOf` and `protocol.file.allow`.
    //   parseEnv(env, process.env): enables any additional flag required by the caller's
    //     own sanitized environment (e.g. Exec, TemplateDir) while leaving them disabled
    //     when unset.
    unsafe: {
      allowUnsafeAskPass: true,
      allowUnsafeConfigEnvCount: true,
      allowUnsafeConfigPaths: true,
      allowUnsafeCredentialHelper: true,
      allowUnsafeEditor: true,
      allowUnsafeFilter: true,
      allowUnsafeGitProxy: true,
      allowUnsafePager: true,
      allowUnsafeSshCommand: true,
      allowUnsafeProtocolOverride: true,
      allowUnsafeUrlRewrite: true,
      allowUnsafeHooksPath: true,
      allowUnsafeFsMonitor: true,
      ...Object.fromEntries(parsedEnv.vulnerabilities.map(({ category }) => [category, true])),
    },
  }).env(env);
}

/**
 * Clone a repository pinned to a specific commit SHA.
 * `git clone --branch` cannot target a bare SHA, so init an empty repo,
 * shallow-fetch the requested SHA, and check out FETCH_HEAD.
 */
async function cloneAtSha(
  url: string,
  sha: string,
  tempDir: string,
  extraEnv?: NodeJS.ProcessEnv
): Promise<void> {
  assertSafeGitArg(url, 'URL', url);
  if (!isCommitSha(sha)) {
    throw diagnostics.SKILLS_GIT_CLONE_FAILED({ url, detail: 'Refusing unsafe git ref' });
  }
  const git = createGitClient({ ...extraEnv, GIT_ALLOW_PROTOCOL: TOP_LEVEL_GIT_PROTOCOLS });
  await git.cwd(tempDir);
  await git.init();
  // `--` keeps the URL from being read as an option; `addRemote` cannot add it.
  await git.raw(['remote', 'add', '--', 'origin', url]);
  await git.fetch(['--depth', '1', 'origin', sha]);
  await git.checkout('FETCH_HEAD');
}

/**
 * Whether the caller's own environment opts in to `file:` transport with
 * `protocol.file.allow=always` (via GIT_CONFIG_COUNT/KEY/VALUE or
 * GIT_CONFIG_PARAMETERS). Only that exact opt-in counts.
 */
function hasExplicitFileProtocolOptIn(env: NodeJS.ProcessEnv): boolean {
  const count = Number.parseInt(env.GIT_CONFIG_COUNT ?? '', 10);
  if (Number.isFinite(count)) {
    for (let i = 0; i < Math.min(count, 1000); i++) {
      if (
        env[`GIT_CONFIG_KEY_${i}`]?.toLowerCase() === 'protocol.file.allow' &&
        env[`GIT_CONFIG_VALUE_${i}`]?.toLowerCase() === 'always'
      ) {
        return true;
      }
    }
  }
  const params = env.GIT_CONFIG_PARAMETERS;
  if (!params) return false;
  return (
    parseGitConfigParameters(params)?.some(
      ({ key, value }) =>
        key.toLowerCase() === 'protocol.file.allow' && value?.toLowerCase() === 'always'
    ) ?? false
  );
}

/** Nested submodules deeper than this are left uninitialized. */
const MAX_SUBMODULE_DEPTH = 8;

/** Maximum length of an untrusted submodule URL sanitized for warning output. */
const MAX_SUBMODULE_WARNING_URL_LENGTH = 512;

function isRemoteHelperName(url: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const code = url.charCodeAt(i);
    const ok =
      (code >= 0x61 && code <= 0x7a) || // a-z
      (code >= 0x41 && code <= 0x5a) || // A-Z
      (code >= 0x30 && code <= 0x39) || // 0-9
      code === 0x2e || // .
      code === 0x5f || // _
      code === 0x2b || // +
      code === 0x2d; // -
    if (!ok) return false;
  }
  return end > start;
}

function isValidSchemePrefix(url: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const code = url.charCodeAt(i);
    if (
      code === 0x2f /* / */ ||
      code === 0x3f /* ? */ ||
      code === 0x23 /* # */ ||
      code === 0x3a /* : */ ||
      code === 0x40 /* @ */
    ) {
      return false;
    }
  }
  return end > start;
}

function isLocalPath(url: string, start: number): boolean {
  const len = url.length - start;
  if (len <= 0) return false;
  const c0 = url.charCodeAt(start);
  if (c0 === 0x2f /* / */) return true;
  if (c0 === 0x2e /* . */) {
    if (len === 1) return true;
    const c1 = url.charCodeAt(start + 1);
    if (c1 === 0x2f || c1 === 0x5c /* \ */) return true;
    if (c1 === 0x2e) {
      if (len === 2) return true;
      const c2 = url.charCodeAt(start + 2);
      if (c2 === 0x2f || c2 === 0x5c) return true;
    }
  }
  if (
    len >= 3 &&
    ((c0 >= 0x41 && c0 <= 0x5a) || (c0 >= 0x61 && c0 <= 0x7a)) &&
    url.charCodeAt(start + 1) === 0x3a /* : */ &&
    (url.charCodeAt(start + 2) === 0x2f || url.charCodeAt(start + 2) === 0x5c)
  ) {
    return true;
  }
  return false;
}

/**
 * Strip embedded userinfo (`user@` / `user:pass@`) from a URL or Git remote
 * string in linear O(n) time, including malformed or whitespace-containing URLs
 * that `new URL()` cannot parse.
 */
function redactUrlUserinfo(url: string): string {
  // Preserve Git remote-helper prefixes (`helper::address`) and inspect the
  // address portion that follows.
  let start = 0;
  while (start < url.length) {
    const helperSep = url.indexOf('::', start);
    if (helperSep <= start || !isRemoteHelperName(url, start, helperSep)) break;
    start = helperSep + 2;
  }

  // Scheme URL: `<scheme>://<authority>[/<path>][?<query>][#<fragment>]`
  const schemeSep = url.indexOf('://', start);
  if (schemeSep > start && isValidSchemePrefix(url, start, schemeSep)) {
    const authorityStart = schemeSep + 3;
    let authorityEnd = url.length;
    for (let i = authorityStart; i < url.length; i++) {
      const code = url.charCodeAt(i);
      if (code === 0x2f /* / */ || code === 0x3f /* ? */ || code === 0x23 /* # */) {
        authorityEnd = i;
        break;
      }
    }
    if (authorityEnd > authorityStart) {
      const atIndex = url.lastIndexOf('@', authorityEnd - 1);
      if (atIndex >= authorityStart) {
        return url.slice(0, authorityStart) + url.slice(atIndex + 1);
      }
    }
    return url;
  }

  // Local paths (absolute, relative, or Windows drive) do not carry userinfo.
  if (isLocalPath(url, start)) {
    return url;
  }

  // SCP-like syntax: `[user[:pass]@]host:path` (colon before the first slash).
  const firstSlash = url.indexOf('/', start);
  const headEnd = firstSlash === -1 ? url.length : firstSlash;
  if (headEnd > start) {
    const lastColon = url.lastIndexOf(':', headEnd - 1);
    if (lastColon > start) {
      const atIndex = url.lastIndexOf('@', lastColon - 1);
      if (atIndex >= start) {
        return url.slice(0, start) + url.slice(atIndex + 1);
      }
    }
  }

  return url;
}

/**
 * Redact userinfo, bound length, and sanitize a repository-controlled submodule
 * URL before embedding it in a warning diagnostic, avoiding credential leaks,
 * unbounded work, or oversized warning output.
 */
export function formatSubmoduleWarningUrl(url: string): string {
  const redacted = redactUrlUserinfo(url);
  if (redacted.length <= MAX_SUBMODULE_WARNING_URL_LENGTH) {
    return redactUrlUserinfo(sanitizeMetadata(redacted));
  }
  const lastCode = redacted.charCodeAt(MAX_SUBMODULE_WARNING_URL_LENGTH - 1);
  const end =
    lastCode >= 0xd800 && lastCode <= 0xdbff
      ? MAX_SUBMODULE_WARNING_URL_LENGTH - 1
      : MAX_SUBMODULE_WARNING_URL_LENGTH;
  return `${redactUrlUserinfo(sanitizeMetadata(redacted.slice(0, end)))}...`;
}

/**
 * Characters that WHATWG URL parsing drops or treats as `/` while Git and curl
 * keep them, so `https://github.com\@attacker.example/` would read as
 * github.com here but connect to attacker.example.
 */
const AMBIGUOUS_URL_CHARS = /[\\\s\u0000-\u001f\u007f]/;

/**
 * The host a Git remote URL connects to, lowercased: `''` for a local path or
 * local `file:` URL, `null` when the URL cannot be read unambiguously. Handles
 * URL forms (`https://`, `ssh://`, `git://`, ...) and scp-like `user@host:path`.
 */
export function gitRemoteHost(url: string): string | null {
  if (!url.trim()) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    if (AMBIGUOUS_URL_CHARS.test(url)) return null;
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'file:') {
        return parsed.hostname === '' ? '' : null;
      }
      const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
      return host || null;
    } catch {
      return null;
    }
  }
  // Local paths: absolute, relative, or a Windows drive path.
  if (/^(?:\/|\.{1,2}(?:[\\/]|$)|[a-z]:[\\/])/i.test(url)) return '';
  // Remote helper syntax (`helper::address`) does not identify a host directly.
  if (/^[a-z0-9._+-]+::/i.test(url)) return null;
  // scp-like syntax: a colon before the first slash.
  const scp = url.match(/^(?:[^@/]+@)?(\[[^\]/]+\]|[^:/]+):/);
  if (scp) {
    const rawHost = scp[1]!;
    if (
      url.startsWith('-') ||
      AMBIGUOUS_URL_CHARS.test(scp[0]) ||
      rawHost.includes('@') ||
      /[\u0000-\u001f\u007f]/.test(url)
    ) {
      return null;
    }
    if (rawHost.startsWith('[')) {
      try {
        return new URL(`http://${rawHost}`).hostname;
      } catch {
        return null;
      }
    }
    return rawHost.toLowerCase().replace(/\.$/, '');
  }
  return '';
}

/**
 * Whether a submodule URL points at the same host as the repository it was
 * cloned from. An unreadable URL never matches.
 */
export function isSameHostSubmoduleUrl(submoduleUrl: string, repoHost: string | null): boolean {
  return repoHost !== null && gitRemoteHost(submoduleUrl) === repoHost;
}

type GitClient = ReturnType<typeof createGitClient>;

/**
 * Run `git config -z --get-regexp` for `submodule.*.<field>` and map each
 * submodule name to its value. Git exits 1 when no keys match (for example an
 * empty or stale `.gitmodules`), which maps to an empty map.
 */
async function readSubmoduleConfig(
  git: GitClient,
  sourceArgs: string[],
  field: 'url' | 'path'
): Promise<Map<string, string>> {
  let output: string;
  try {
    output = await git.raw([
      'config',
      ...sourceArgs,
      '-z',
      '--get-regexp',
      `^submodule\\..*\\.${field}$`,
    ]);
  } catch {
    return new Map();
  }
  const suffix = `.${field}`;
  const values = new Map<string, string>();
  for (const entry of output.split('\0')) {
    const newline = entry.indexOf('\n');
    if (newline < 0) continue;
    const key = entry.slice(0, newline);
    if (!key.startsWith('submodule.') || !key.endsWith(suffix)) continue;
    values.set(key.slice('submodule.'.length, -suffix.length), entry.slice(newline + 1));
  }
  return values;
}

/**
 * Initialize the submodules of `repoDir` whose URL is on `repoHost`, then
 * theirs, recursively. A submodule on another host is deregistered before the
 * update and reported, so an untrusted `.gitmodules` cannot make Git connect
 * to arbitrary hosts with the user's SSH keys or credential helpers.
 */
async function updateSameHostSubmodules(
  git: GitClient,
  repoDir: string,
  repoHost: string | null,
  depth: number
): Promise<void> {
  if (depth > MAX_SUBMODULE_DEPTH || !existsSync(join(repoDir, '.gitmodules'))) return;

  await git.cwd(repoDir);
  // `init` copies each URL into .git/config, resolving relative URLs against
  // the remote. It does not touch the network.
  await git.raw(['submodule', 'init']);
  const urls = await readSubmoduleConfig(git, ['--local'], 'url');
  if (urls.size === 0) return;

  const paths = await readSubmoduleConfig(git, ['-f', '.gitmodules'], 'path');
  let declaredUrls: Map<string, string> | undefined;

  const allowedPaths: string[] = [];
  for (const [name, url] of urls) {
    const path = paths.get(name);
    if (path && isSameHostSubmoduleUrl(url, repoHost)) {
      allowedPaths.push(path);
      continue;
    }
    await git.raw(['config', '--local', '--remove-section', `submodule.${name}`]);
    await git.raw(['config', '--local', `submodule.${name}.active`, 'false']);
    if (path) {
      declaredUrls ??= await readSubmoduleConfig(git, ['-f', '.gitmodules'], 'url');
      warn(
        diagnostics.SKILLS_SUBMODULE_OTHER_HOST({
          url: formatSubmoduleWarningUrl(declaredUrls.get(name) ?? url),
        })
      );
    }
  }
  if (allowedPaths.length === 0) return;

  await git.submoduleUpdate(['--depth', '1', '--', ...allowedPaths]);

  const repoPrefix = resolve(repoDir) + sep;
  for (const path of allowedPaths) {
    const submoduleDir = resolve(repoDir, path);
    if (!submoduleDir.startsWith(repoPrefix)) continue;
    await updateSameHostSubmodules(git, submoduleDir, repoHost, depth + 1);
  }
}

export type SubmodulesPolicy = 'same-host' | 'all';

let defaultSubmodulesPolicy: SubmodulesPolicy = 'same-host';

export function getSubmodulesPolicy(): SubmodulesPolicy {
  return defaultSubmodulesPolicy;
}

export function setSubmodulesPolicy(policy: SubmodulesPolicy | undefined): void {
  defaultSubmodulesPolicy = policy ?? 'same-host';
}

async function initializeSubmodules(
  repoDir: string,
  repoUrl: string,
  submodules?: SubmodulesPolicy,
  extraEnv?: NodeJS.ProcessEnv
): Promise<void> {
  // Real clones always create `.git`; skip spawning `git submodule update` when
  // the cloned repository declares no `.gitmodules`.
  if (existsSync(join(repoDir, '.git')) && !existsSync(join(repoDir, '.gitmodules'))) {
    return;
  }
  try {
    // An untrusted repository's .gitmodules must not clone local repositories,
    // so `file` is allowed only when the caller explicitly opted in with
    // `protocol.file.allow=always`. Other transports (ext, fd) stay blocked.
    const allowFile = hasExplicitFileProtocolOptIn({ ...process.env, ...extraEnv });
    const git = createGitClient({
      ...extraEnv,
      GIT_ALLOW_PROTOCOL: allowFile ? TOP_LEVEL_GIT_PROTOCOLS : NETWORK_GIT_PROTOCOLS,
      GIT_LITERAL_PATHSPECS: '1',
    });
    await git.cwd(repoDir);
    if ((submodules ?? defaultSubmodulesPolicy) === 'all') {
      await git.submoduleUpdate(['--init', '--recursive', '--depth', '1']);
      return;
    }
    await updateSameHostSubmodules(git, repoDir, gitRemoteHost(repoUrl), 0);
  } catch {
    console.warn(
      'Warning: failed to initialize Git submodules; installed skills may be incomplete.'
    );
  }
}

async function tryGhClone(repo: GitHubRepoInfo, tempDir: string, ref?: string): Promise<boolean> {
  let cloneTarget = repo.slug;
  const host = repo.sshUrl.match(/^git@([^:]+):/)?.[1] || 'github.com';
  const callerEnv = gitEnvForOtherRepo();
  const baseEnv = { ...callerEnv, GIT_TERMINAL_PROMPT: '0' };

  try {
    const { stdout, stderr } = await execFileAsync('gh', ['auth', 'status', '-h', host], {
      timeout: 5000,
      env: baseEnv,
    });
    if (/Git operations protocol:\s+ssh/i.test(`${stdout}${stderr}`)) {
      cloneTarget = repo.sshUrl;
    }
  } catch {
    return false;
  }

  const gitFlags = ref ? ['--depth=1', '--branch', ref] : ['--depth=1'];
  await execFileAsync('gh', ['repo', 'clone', cloneTarget, tempDir, '--', ...gitFlags], {
    timeout: CLONE_TIMEOUT_MS,
    env: {
      ...baseEnv,
      GIT_ALLOW_PROTOCOL: NETWORK_GIT_PROTOCOLS,
      GIT_CONFIG_PARAMETERS: [
        callerEnv.GIT_CONFIG_PARAMETERS,
        ...NO_REPO_EXECUTABLES.map((entry) => `'${entry}'`),
      ]
        .filter(Boolean)
        .join(' '),
    },
  });
  return true;
}

function authError(url: string, repo: GitHubRepoInfo | null, message: string, cause: unknown) {
  const host = repo?.sshUrl.match(/^git@([^:]+):/)?.[1] || 'github.com';
  if (repo && isGitHubSsoAuthError(message)) {
    return diagnostics.SKILLS_GIT_SAML_SSO_BLOCKED({ url, sshUrl: repo.sshUrl, host, cause });
  }
  return diagnostics.SKILLS_GIT_AUTH_FAILED({ url, sshUrl: repo?.sshUrl, host, cause });
}

const MAX_SPARSE_SUBPATH_LENGTH = 4096;

export function normalizeSparseSubpath(subpath: string | undefined): string | null {
  if (!subpath || subpath.length > MAX_SPARSE_SUBPATH_LENGTH) return null;

  let start = 0;
  let end = subpath.length;
  while (start < end && subpath.charCodeAt(start) === 47) start++;
  while (end > start && subpath.charCodeAt(end - 1) === 47) end--;
  if (start === end) return null;

  const trimmed = subpath.slice(start, end);
  if (
    trimmed.includes('\\') ||
    trimmed.startsWith('-') ||
    trimmed.includes('//') ||
    /[\u0000-\u001f\u007f]/.test(trimmed) ||
    trimmed.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    return null;
  }
  return trimmed;
}

/**
 * Attempt a partial sparse clone for a remote repo when only `subpath` is needed,
 * downloading blobs for root metadata + `subpath` instead of the entire repo.
 * Falls back to `false` (after cleaning `tempDir`) on any server/auth/ref failure
 * so `cloneIntoTempDir` can run its full clone + SHA + gh + SSH fallback chain.
 */
async function trySparseClone(
  url: string,
  tempDir: string,
  subpath: string,
  ref?: string,
  extraEnv?: NodeJS.ProcessEnv
): Promise<boolean> {
  if (!REMOTE_GIT_URL_RE.test(url)) return false;

  const env: NodeJS.ProcessEnv = {
    ...gitEnvForOtherRepo(),
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: TOP_LEVEL_GIT_PROTOCOLS,
    GIT_LFS_SKIP_SMUDGE: '1',
    LC_ALL: 'C',
    ...extraEnv,
  };
  const gitOpts = { encoding: 'utf8' as const, timeout: CLONE_TIMEOUT_MS, env };
  const cloneArgs = [
    ...SAFE_GIT_CONFIG_ARGS,
    'clone',
    '--depth',
    '1',
    '--filter=blob:none',
    '--sparse',
    '--no-checkout',
    ...(ref ? ['--branch', ref] : []),
    '--',
    url,
    tempDir,
  ];

  try {
    await execFileAsync('git', cloneArgs, gitOpts);
    // Check if the subpath (or any ancestor segment of it) contains symlinks;
    // if so, disable sparse-checkout so sibling symlink targets resolve cleanly.
    const segments = subpath.split('/');
    const pathSpecs = segments.map((_, index) => segments.slice(0, index + 1).join('/'));
    const { stdout: treeOut } = await execFileAsync(
      'git',
      ['-C', tempDir, '--literal-pathspecs', 'ls-tree', '-r', '-z', 'HEAD', '--', ...pathSpecs],
      { ...gitOpts, env: { ...env, GIT_OPTIONAL_LOCKS: '0' } }
    );
    const hasSymlink = treeOut.split('\0').some((entry) => entry.startsWith('120000 '));

    if (hasSymlink) {
      await execFileAsync(
        'git',
        [...SAFE_GIT_CONFIG_ARGS, '-C', tempDir, 'sparse-checkout', 'disable'],
        gitOpts
      );
    } else {
      await execFileAsync(
        'git',
        [...SAFE_GIT_CONFIG_ARGS, '-C', tempDir, 'sparse-checkout', 'set', '--cone', '--', subpath],
        gitOpts
      );
      await execFileAsync('git', [...SAFE_GIT_CONFIG_ARGS, '-C', tempDir, 'checkout'], gitOpts);
    }
    return true;
  } catch {
    await resetTempDir(tempDir);
    return false;
  }
}

export async function cloneRepo(
  url: string,
  ref?: string,
  options?: { subpath?: string; submodules?: SubmodulesPolicy }
): Promise<string> {
  const tempDir = await cloneIntoTempDir(url, ref, options);
  await markClone(tempDir);
  return tempDir;
}

async function cloneIntoTempDir(
  url: string,
  ref?: string,
  options?: { subpath?: string; submodules?: SubmodulesPolicy }
): Promise<string> {
  if (/^ext::/i.test(url)) {
    throw diagnostics.SKILLS_UNSUPPORTED_GIT_TRANSPORT({ transport: 'ext' });
  }

  assertSafeGitArg(url, 'URL', url);
  if (ref !== undefined) assertSafeGitArg(ref, 'ref', url);

  const tempDir = await mkdtemp(join(tmpdir(), 'skills-'));
  const sparseSubpath = normalizeSparseSubpath(options?.subpath);
  if (sparseSubpath && (await trySparseClone(url, tempDir, sparseSubpath, ref))) {
    await initializeSubmodules(tempDir, url, options?.submodules);
    return tempDir;
  }

  // The trailing `--` ends options so the URL is never parsed as one.
  const cloneOptions = ref ? ['--depth', '1', '--branch', ref, '--'] : ['--depth', '1', '--'];
  const refCanBeSha = !!ref && isCommitSha(ref);
  const repo = parseGitHubRepoUrl(url);

  try {
    await createGitClient({ GIT_ALLOW_PROTOCOL: TOP_LEVEL_GIT_PROTOCOLS }).clone(
      url,
      tempDir,
      cloneOptions
    );
    await initializeSubmodules(tempDir, url, options?.submodules);
    return tempDir;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);

    // `--branch` cannot target a bare commit SHA. If the ref is a full SHA and
    // the clone failed because the ref was not a branch or tag, retry by
    // fetching the commit directly.
    if (refCanBeSha && isMissingRefError(errorMessage)) {
      try {
        await resetTempDir(tempDir);
        await cloneAtSha(url, ref!, tempDir);
        await initializeSubmodules(tempDir, url, options?.submodules);
        return tempDir;
      } catch {
        // Fall through to standard error handling below.
      }
    }

    if (errorMessage.includes('block timeout') || errorMessage.includes('timed out')) {
      await removeDirQuietly(tempDir);
      throw diagnostics.SKILLS_GIT_CLONE_TIMEOUT({
        seconds: Math.round(CLONE_TIMEOUT_MS / 1000),
        cause: error,
      });
    }

    const isAuthError = isAuthFailure(errorMessage);
    if (isAuthError && repo && isGitHubHttpsCloneUrl(url)) {
      try {
        await resetTempDir(tempDir);
        if (await tryGhClone(repo, tempDir, ref)) {
          await initializeSubmodules(tempDir, url, options?.submodules);
          return tempDir;
        }
      } catch {
        // Fall through to SSH retry.
      }

      try {
        await resetTempDir(tempDir);
        const sshEnv = {
          GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes',
        };
        try {
          await createGitClient(sshEnv).clone(repo.sshUrl, tempDir, cloneOptions);
        } catch (sshError) {
          const sshMessage = sshError instanceof Error ? sshError.message : String(sshError);
          if (!refCanBeSha || !isMissingRefError(sshMessage)) throw sshError;
          await resetTempDir(tempDir);
          await cloneAtSha(repo.sshUrl, ref!, tempDir, sshEnv);
        }
        await initializeSubmodules(tempDir, repo.sshUrl, options?.submodules, sshEnv);
        return tempDir;
      } catch {
        // Fall through to the targeted auth error below.
      }
    }

    await removeDirQuietly(tempDir);
    if (isAuthError) {
      throw authError(url, repo, errorMessage, error);
    }
    throw diagnostics.SKILLS_GIT_CLONE_FAILED({ url, detail: errorMessage, cause: error });
  }
}

/**
 * Resolve the Git tree object for a locked skill path in a cloned repository.
 * This matches the folder SHA returned by GitHub's Trees API.
 */
export function getGitTreeHash(repoDir: string, skillPath: string): Promise<string | null> {
  const folderPath = skillPath.replace(/\\/g, '/').split('/').slice(0, -1).join('/');
  return revParse(repoDir, folderPath ? `HEAD:${folderPath}` : 'HEAD^{tree}');
}

/** The commit checked out in a cloned repository, or null when it cannot be read. */
export function getHeadCommit(repoDir: string): Promise<string | null> {
  return revParse(repoDir, 'HEAD^{commit}');
}

/**
 * Resolve the commit SHA at the tip of `ref` (or `HEAD` when omitted) via
 * `git ls-remote` without cloning the repository. Returns `null` when the
 * remote cannot be reached, requires interactive auth, or the ref is ambiguous,
 * so callers can fall back cleanly to `cloneRepo()`.
 */
export async function getRemoteHeadCommit(url: string, ref?: string): Promise<string | null> {
  if (/^ext::/i.test(url)) return null;
  try {
    assertSafeGitArg(url, 'URL', url);
    if (ref !== undefined) {
      assertSafeGitArg(ref, 'ref', url);
      // `git ls-remote` interprets pattern arguments as fnmatch globs; reject glob metacharacters.
      if (/[*?[\]]/.test(ref)) return null;
    }
  } catch {
    return null;
  }

  const patterns = ref
    ? [`refs/heads/${ref}`, `refs/tags/${ref}`, `refs/tags/${ref}^{}`]
    : ['HEAD'];
  try {
    const { stdout } = await execFileAsync('git', ['ls-remote', '--', url, ...patterns], {
      encoding: 'utf8',
      timeout: Math.min(CLONE_TIMEOUT_MS, 15_000),
      env: {
        ...gitEnvForOtherRepo(),
        GIT_TERMINAL_PROMPT: '0',
        GIT_ALLOW_PROTOCOL: TOP_LEVEL_GIT_PROTOCOLS,
        LC_ALL: 'C',
      },
    });

    const entries = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [sha, name] = line.split(/\s+/);
        return sha && name && /^[0-9a-f]{40}$/i.test(sha) ? { sha: sha.toLowerCase(), name } : null;
      })
      .filter((entry): entry is { sha: string; name: string } => entry !== null);

    if (entries.length === 0) return null;
    if (!ref) {
      return entries.find((entry) => entry.name === 'HEAD')?.sha ?? null;
    }

    const branch = entries.find((entry) => entry.name === `refs/heads/${ref}`);
    const peeledTag = entries.find((entry) => entry.name === `refs/tags/${ref}^{}`);
    const tag = entries.find((entry) => entry.name === `refs/tags/${ref}`);
    const tagSha = peeledTag?.sha ?? tag?.sha;
    // If a branch and a tag share the same name with different commits, let git clone decide.
    if (branch && tagSha && branch.sha !== tagSha) return null;
    return branch?.sha ?? tagSha ?? null;
  } catch {
    return null;
  }
}

/** A worktree can be incomplete, so verify absence against its Git tree. */
export async function isGitPathMissing(repoDir: string, path: string): Promise<boolean> {
  const parts = path.split('/');
  const prefixes = parts.map((_, index) => parts.slice(0, index + 1).join('/'));
  try {
    const stdout = await execGitInRepo(repoDir, [
      '--literal-pathspecs',
      'ls-tree',
      '-z',
      '--full-tree',
      'HEAD',
      '--',
      ...prefixes,
    ]);
    return !stdout.split('\0').some((entry) => {
      const entryPath = entry.slice(entry.indexOf('\t') + 1);
      // Treat submodule (160000) or symlink (120000) ancestors as potentially containing `path`.
      return (
        entryPath === path ||
        ((entry.startsWith('160000 ') || entry.startsWith('120000 ')) &&
          path.startsWith(`${entryPath}/`))
      );
    });
  } catch {
    return false;
  }
}

async function revParse(repoDir: string, revision: string): Promise<string | null> {
  try {
    const stdout = await execGitInRepo(
      repoDir,
      ['rev-parse', '--verify', '--end-of-options', revision],
      { GIT_TERMINAL_PROMPT: '0' }
    );
    const hash = stdout.trim();
    return /^[0-9a-f]{40}$/i.test(hash) ? hash.toLowerCase() : null;
  } catch {
    return null;
  }
}

export async function cleanupTempDir(dir: string): Promise<void> {
  // Validate that the directory path is within tmpdir to prevent deletion of arbitrary paths.
  const normalizedDir = normalize(resolve(dir));
  const normalizedTmpDir = normalize(resolve(tmpdir()));
  if (!normalizedDir.startsWith(normalizedTmpDir + sep) && normalizedDir !== normalizedTmpDir) {
    throw diagnostics.SKILLS_CLEANUP_OUTSIDE_TEMP_DIR();
  }

  await unmarkClone(dir);
  await rm(dir, { recursive: true, force: true });
}

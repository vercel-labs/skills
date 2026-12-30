import { simpleGit } from 'simple-git';
import { parseEnv } from '@simple-git/argv-parser';
import { join, normalize, resolve, sep } from 'path';
import { existsSync, realpathSync } from 'fs';
import { mkdtemp, mkdir, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { isUtf8 } from 'buffer';
import { diagnostics, warn } from '../diagnostics.ts';
import { sanitizeMetadata } from '../skills/sanitize.ts';
import { getGitHubHost, isGitHubHost } from './github-host.ts';
import { markClone, unmarkClone } from './clone-marker.ts';
import { gitEnvForOtherRepo, NO_REPO_EXECUTABLES, parseGitConfigParameters } from './git-env.ts';

const DEFAULT_CLONE_TIMEOUT_MS = 300_000; // 5 minutes
const NETWORK_GIT_PROTOCOLS = 'https:http:ssh:git';
// Allow `file` for top-level clones (local sources and `url.*.insteadOf` mirrors).
// Block `file` in `.gitmodules` unless the caller opted in, and never allow it in `gh`.
const TOP_LEVEL_GIT_PROTOCOLS = `${NETWORK_GIT_PROTOCOLS}:file`;
const CLONE_TIMEOUT_MS = (() => {
  const raw = process.env.SKILLS_CLONE_TIMEOUT_MS;
  const parsed = raw !== undefined && /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_CLONE_TIMEOUT_MS;
})();
const execFileAsync = promisify(execFile);

const GIT_CONFIG_OVERRIDES = [
  'filter.lfs.required=false',
  'filter.lfs.smudge=',
  'filter.lfs.clean=',
  'filter.lfs.process=',
  'core.longpaths=true',
  'submodule.recurse=false',
  'safe.bareRepository=explicit',
  ...NO_REPO_EXECUTABLES,
] as const;

const SAFE_GIT_CONFIG_ARGS = GIT_CONFIG_OVERRIDES.flatMap((entry) => ['-c', entry]);
const REMOTE_GIT_URL_RE = /^(?:https?:\/\/|ssh:\/\/|git@)/i;
/** Chars WHATWG URL drops or rewrites to `/` while Git/curl keep them (host-confusion guard). */
const AMBIGUOUS_URL_CHARS = /[\\\s\u0000-\u001f\u007f]/;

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

function execGitInRepoBuffer(
  repoDir: string,
  args: string[],
  extraEnv?: NodeJS.ProcessEnv
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    execFile(
      'git',
      [...SAFE_GIT_CONFIG_ARGS, '-C', repoDir, ...args],
      {
        encoding: 'buffer',
        timeout: CLONE_TIMEOUT_MS,
        env: {
          ...gitEnvForOtherRepo(),
          GIT_OPTIONAL_LOCKS: '0',
          LC_ALL: 'C',
          ...extraEnv,
        },
      },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
      }
    );
  });
}

function execGitInRepo(
  repoDir: string,
  args: string[],
  extraEnv?: NodeJS.ProcessEnv
): Promise<string> {
  return execGitInRepoBuffer(repoDir, args, extraEnv).then((stdout) => stdout.toString('utf8'));
}

/** True for a 40-char commit SHA (used as fallback after `--branch` fails). */
export function isCommitSha(ref: string): boolean {
  return /^[0-9a-f]{40}$/i.test(ref);
}

/** True when git reports a missing branch/tag ref across client and upload-pack errors. */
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

/** Reject option-like (`-`) or control-char Git URLs/refs (defense-in-depth alongside `--`). */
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

interface TokenAuth {
  token: string;
  encoded: string;
  env: NodeJS.ProcessEnv;
}

function getGitLabOrigin(): string | null {
  const raw = process.env.CI_SERVER_URL?.trim();
  if (!raw) return 'https://gitlab.com';
  if (AMBIGUOUS_URL_CHARS.test(raw)) return null;
  try {
    const parsed = new URL(raw);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function isExtraHeaderForOrigin(key: string, origin: string): boolean {
  const lower = key.toLowerCase();
  return (
    lower === 'http.extraheader' ||
    lower === `http.${origin}/.extraheader` ||
    lower === `http.${origin}.extraheader`
  );
}

/** Build host-scoped `GIT_CONFIG_*` auth header env for GitHub/GitLab HTTPS URLs without touching URLs or clobbering caller git config. */
function resolveTokenAuth(url: string): TokenAuth | null {
  if (AMBIGUOUS_URL_CHARS.test(url)) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;

  let origin: string;
  let username: string;
  let token: string | undefined;

  const githubOrigin = `https://${getGitHubHost().toLowerCase()}`;
  if (parsed.origin === githubOrigin) {
    origin = githubOrigin;
    username = 'x-access-token';
    token = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim();
  } else {
    const gitlabOrigin = getGitLabOrigin();
    if (!gitlabOrigin || parsed.origin !== gitlabOrigin) return null;
    origin = gitlabOrigin;
    const gitlabToken = process.env.GITLAB_TOKEN?.trim();
    if (gitlabToken) {
      username = 'oauth2';
      token = gitlabToken;
    } else {
      username = 'gitlab-ci-token';
      token = process.env.CI_JOB_TOKEN?.trim();
    }
  }
  if (!token) return null;

  // Respect existing GIT_CONFIG_COUNT entries and avoid duplicating an explicit caller extraheader.
  const rawCount = process.env.GIT_CONFIG_COUNT;
  if (rawCount !== undefined && !/^\d+$/.test(rawCount)) return null;
  const existingCount = rawCount ? Number.parseInt(rawCount, 10) : 0;
  for (let i = 0; i < Math.min(existingCount, 1000); i++) {
    const key = process.env[`GIT_CONFIG_KEY_${i}`];
    if (key && isExtraHeaderForOrigin(key, origin)) return null;
  }
  const params = process.env.GIT_CONFIG_PARAMETERS;
  if (
    params &&
    parseGitConfigParameters(params)?.some(({ key }) => isExtraHeaderForOrigin(key, origin))
  ) {
    return null;
  }

  const encoded = Buffer.from(`${username}:${token}`).toString('base64');
  return {
    token,
    encoded,
    env: {
      GIT_CONFIG_COUNT: String(existingCount + 1),
      [`GIT_CONFIG_KEY_${existingCount}`]: `http.${origin}/.extraheader`,
      [`GIT_CONFIG_VALUE_${existingCount}`]: `AUTHORIZATION: basic ${encoded}`,
    },
  };
}

function redactTokenAuth(text: string, tokenAuth: TokenAuth | null): string {
  if (!tokenAuth) return text;
  return text.replaceAll(tokenAuth.encoded, '[REDACTED]').replaceAll(tokenAuth.token, '[REDACTED]');
}

function createGitClient(extraEnv?: NodeJS.ProcessEnv) {
  const env: NodeJS.ProcessEnv = {
    ...gitEnvForOtherRepo(),
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: NETWORK_GIT_PROTOCOLS,
    // Skip LFS smudge downloads when git-lfs is installed (#952).
    GIT_LFS_SKIP_SMUDGE: '1',
    // Force English git output so error regexes match under non-English locales (#2505).
    LC_ALL: 'C',
    ...extraEnv,
  };

  const parsedEnv = parseEnv(env, process.env);

  return simpleGit({
    timeout: { block: CLONE_TIMEOUT_MS },
    // Disable LFS filters when git-lfs is absent (heygen-com/hyperframes#407) and enable Windows longpaths (#2613).
    config: [...GIT_CONFIG_OVERRIDES],
    // Allowlist our hard-coded config overrides and caller GIT_CONFIG_KEY_* keys for simple-git v4.1+.
    allowConfig: [
      'filter.lfs.required',
      'submodule.recurse',
      'safe.bareRepository',
      ...parsedEnv.config.write.map(({ key }) => key).filter((key) => !key.includes('*')),
    ],
    // Forward sanitized caller env vars past simple-git v4's env allowlist.
    allowEnvironment: Object.keys(env),
    // Enable only simple-git unsafe flags needed by our hard-coded overrides or sanitized caller env;
    // untrusted URLs/refs are validated and placed after `--`.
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

/** Shallow-fetch and check out a bare commit SHA (`git clone --branch` cannot target SHAs). */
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
  // Use raw `--` so the URL cannot parse as an option (`addRemote` lacks `--`).
  await git.raw(['remote', 'add', '--', 'origin', url]);
  await git.fetch(['--depth', '1', 'origin', sha]);
  await git.checkout('FETCH_HEAD');
}

/** True when caller env sets `protocol.file.allow=always`. */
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

function nonInteractiveSshEnv(): NodeJS.ProcessEnv {
  return { GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes' };
}

const MAX_SUBMODULE_DEPTH = 8;

const SUBMODULE_PATH_BATCH = 100;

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

/** Strip `user[:pass]@` from URLs/remotes in O(n) time, even when `new URL()` fails. */
function redactUrlUserinfo(url: string): string {
  // Skip Git remote-helper prefix (`helper::address`).
  let start = 0;
  while (start < url.length) {
    const helperSep = url.indexOf('::', start);
    if (helperSep <= start || !isRemoteHelperName(url, start, helperSep)) break;
    start = helperSep + 2;
  }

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

  if (isLocalPath(url, start)) {
    return url;
  }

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

/** Redact credentials, cap length, and sanitize an untrusted submodule URL for warnings. */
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

/** Lowercase host of a Git remote URL (`''` for local/file, `null` if ambiguous). */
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
  if (/^(?:\/|\.{1,2}(?:[\\/]|$)|[a-z]:[\\/])/i.test(url)) return '';
  // Remote helpers (`helper::address`) hide the target host.
  if (/^[a-z0-9._+-]+::/i.test(url)) return null;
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

export function isSameHostSubmoduleUrl(submoduleUrl: string, repoHost: string | null): boolean {
  return repoHost !== null && gitRemoteHost(submoduleUrl) === repoHost;
}

type GitClient = ReturnType<typeof createGitClient>;

const SUBMODULE_PREFIX = Buffer.from('submodule.');
const GITLINK_PREFIX = Buffer.from('160000 ');

interface SubmoduleConfigEntry {
  name: string | null;
  value: string | null;
  duplicate: boolean;
}

interface SubmoduleConfigMap {
  entries: Map<string, SubmoduleConfigEntry>;
  ambiguousValues: Set<string>;
}

function* splitBufferNul(output: Buffer): Generator<Buffer> {
  let offset = 0;
  while (offset < output.length) {
    const nul = output.indexOf(0x00, offset);
    const end = nul === -1 ? output.length : nul;
    yield output.subarray(offset, end);
    offset = nul === -1 ? output.length : nul + 1;
  }
}

/** Parse NUL-delimited `git config -z --list` bytes for `submodule.<name>.<field>`, preserving exact raw bytes. */
function parseSubmoduleConfigBuffer(output: Buffer, field: 'url' | 'path'): SubmoduleConfigMap {
  const suffix = Buffer.from(`.${field}`);
  const entries = new Map<string, SubmoduleConfigEntry>();
  const seenValues = new Set<string>();
  const ambiguousValues = new Set<string>();

  for (const record of splitBufferNul(output)) {
    const newline = record.indexOf(0x0a);
    if (newline < 0) continue;

    const keyBuf = record.subarray(0, newline);
    if (
      keyBuf.length <= SUBMODULE_PREFIX.length + suffix.length ||
      !keyBuf.subarray(0, SUBMODULE_PREFIX.length).equals(SUBMODULE_PREFIX) ||
      !keyBuf.subarray(keyBuf.length - suffix.length).equals(suffix)
    ) {
      continue;
    }

    const nameBuf = keyBuf.subarray(SUBMODULE_PREFIX.length, keyBuf.length - suffix.length);
    const valueBuf = record.subarray(newline + 1);
    const nameHex = nameBuf.toString('hex');
    const name = isUtf8(nameBuf) ? nameBuf.toString('utf8') : null;
    const value = isUtf8(valueBuf) ? valueBuf.toString('utf8') : null;

    const existing = entries.get(nameHex);
    if (existing) {
      existing.duplicate = true;
      if (existing.value !== null) ambiguousValues.add(existing.value);
      if (value !== null) ambiguousValues.add(value);
      continue;
    }

    if (value !== null) {
      if (name === null || seenValues.has(value)) {
        ambiguousValues.add(value);
      } else {
        seenValues.add(value);
      }
    }

    entries.set(nameHex, { name, value, duplicate: false });
  }

  return { entries, ambiguousValues };
}

/** Read raw NUL-delimited `git config -z --list` output (empty buffer on error). */
function readGitConfigListBuffer(
  repoDir: string,
  sourceArgs: string[],
  extraEnv?: NodeJS.ProcessEnv
): Promise<Buffer> {
  return execGitInRepoBuffer(repoDir, ['config', ...sourceArgs, '-z', '--list'], extraEnv).catch(
    () => Buffer.alloc(0)
  );
}

function isSafeSubmodulePath(path: string): boolean {
  if (!path || path.startsWith('/') || path.includes('\\') || /[\u0000-\u001f\u007f]/.test(path)) {
    return false;
  }
  return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/** Return the subset of `candidatePaths` that are actual `160000` gitlink entries in `HEAD`. */
async function listGitlinkPaths(
  repoDir: string,
  candidatePaths: string[],
  extraEnv?: NodeJS.ProcessEnv
): Promise<Set<string>> {
  const gitlinks = new Set<string>();
  for (let start = 0; start < candidatePaths.length; start += SUBMODULE_PATH_BATCH) {
    const batch = candidatePaths.slice(start, start + SUBMODULE_PATH_BATCH);
    const output = await execGitInRepoBuffer(
      repoDir,
      ['--literal-pathspecs', 'ls-tree', '-d', '-z', '--full-tree', 'HEAD', '--', ...batch],
      extraEnv
    );
    for (const record of splitBufferNul(output)) {
      if (
        record.length <= GITLINK_PREFIX.length ||
        !record.subarray(0, GITLINK_PREFIX.length).equals(GITLINK_PREFIX)
      ) {
        continue;
      }
      const tab = record.indexOf(0x09);
      if (tab < 0) continue;
      const pathBuf = record.subarray(tab + 1);
      if (isUtf8(pathBuf)) {
        gitlinks.add(pathBuf.toString('utf8'));
      }
    }
  }
  return gitlinks;
}

/** Resolve an initialized submodule directory inside `parentDir`, rejecting missing `.git` or symlink escape. */
function resolveContainedSubmoduleDir(parentDir: string, subPath: string): string | null {
  try {
    const realParent = realpathSync(parentDir);
    const parentPrefix = realParent.endsWith(sep) ? realParent : realParent + sep;
    const candidate = resolve(realParent, subPath);
    if (!existsSync(join(candidate, '.git'))) return null;
    const realCandidate = realpathSync(candidate);
    return realCandidate.startsWith(parentPrefix) ? realCandidate : null;
  } catch {
    return null;
  }
}

/** Init submodules on `repoHost` recursively; deregister and warn on cross-host URLs to protect SSH/Git credentials. */
async function updateSameHostSubmodules(
  git: GitClient,
  repoDir: string,
  repoHost: string | null,
  depth: number,
  requestedPaths?: string[],
  extraEnv?: NodeJS.ProcessEnv
): Promise<void> {
  if (depth > MAX_SUBMODULE_DEPTH || !existsSync(join(repoDir, '.gitmodules'))) return;

  await git.cwd(repoDir);
  // `init` resolves relative URLs into .git/config offline.
  if (requestedPaths) {
    for (let start = 0; start < requestedPaths.length; start += SUBMODULE_PATH_BATCH) {
      await git.raw([
        'submodule',
        'init',
        '--',
        ...requestedPaths.slice(start, start + SUBMODULE_PATH_BATCH),
      ]);
    }
  } else {
    await git.raw(['submodule', 'init']);
  }
  const localConfig = await readGitConfigListBuffer(repoDir, ['--local'], extraEnv);
  const urls = parseSubmoduleConfigBuffer(localConfig, 'url');
  if (urls.entries.size === 0) return;

  const gitmodulesConfig = await readGitConfigListBuffer(repoDir, ['-f', '.gitmodules'], extraEnv);
  const paths = parseSubmoduleConfigBuffer(gitmodulesConfig, 'path');
  const declaredUrls = parseSubmoduleConfigBuffer(gitmodulesConfig, 'url');
  const requestedSet = requestedPaths ? new Set(requestedPaths) : undefined;

  const eligibleByName = new Map<string, string>();
  for (const [nameHex, urlEntry] of urls.entries) {
    const pathEntry = paths.entries.get(nameHex);
    const declaredUrlEntry = declaredUrls.entries.get(nameHex);
    const path = pathEntry && !pathEntry.duplicate ? pathEntry.value : null;
    if (requestedSet && (!path || !requestedSet.has(path))) continue;
    if (
      urlEntry.name !== null &&
      !urlEntry.duplicate &&
      urlEntry.value !== null &&
      path !== null &&
      !paths.ambiguousValues.has(path) &&
      isSafeSubmodulePath(path) &&
      (!declaredUrlEntry || (!declaredUrlEntry.duplicate && declaredUrlEntry.value !== null)) &&
      isSameHostSubmoduleUrl(urlEntry.value, repoHost)
    ) {
      eligibleByName.set(nameHex, path);
    }
  }
  const gitlinkPaths =
    eligibleByName.size > 0
      ? await listGitlinkPaths(repoDir, [...eligibleByName.values()], extraEnv)
      : new Set<string>();

  const allowedPaths: string[] = [];
  for (const [nameHex, urlEntry] of urls.entries) {
    const pathEntry = paths.entries.get(nameHex);
    const path = pathEntry && !pathEntry.duplicate ? pathEntry.value : null;
    if (requestedSet && (!path || !requestedSet.has(path))) {
      continue;
    }
    const eligiblePath = eligibleByName.get(nameHex);
    if (eligiblePath !== undefined && gitlinkPaths.has(eligiblePath)) {
      allowedPaths.push(eligiblePath);
      continue;
    }
    if (urlEntry.name !== null) {
      await git.raw(['config', '--local', '--remove-section', `submodule.${urlEntry.name}`]);
      await git.raw(['config', '--local', `submodule.${urlEntry.name}.active`, 'false']);
    }
    if (
      path !== null &&
      urlEntry.value !== null &&
      !isSameHostSubmoduleUrl(urlEntry.value, repoHost)
    ) {
      const declaredUrl = declaredUrls.entries.get(nameHex)?.value;
      warn(
        diagnostics.SKILLS_SUBMODULE_OTHER_HOST({
          url: formatSubmoduleWarningUrl(declaredUrl ?? urlEntry.value),
        })
      );
    }
  }
  if (allowedPaths.length === 0) return;

  for (let start = 0; start < allowedPaths.length; start += SUBMODULE_PATH_BATCH) {
    await git.submoduleUpdate([
      '--depth',
      '1',
      '--',
      ...allowedPaths.slice(start, start + SUBMODULE_PATH_BATCH),
    ]);
  }

  for (const path of allowedPaths) {
    const submoduleDir = resolveContainedSubmoduleDir(repoDir, path);
    if (!submoduleDir) continue;
    await updateSameHostSubmodules(git, submoduleDir, repoHost, depth + 1, undefined, extraEnv);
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

interface CloneContext {
  repoUrl: string;
  submodules?: SubmodulesPolicy;
  extraEnv?: NodeJS.ProcessEnv;
}

const cloneContexts = new Map<string, CloneContext>();

function recordCloneContext(
  dir: string,
  repoUrl: string,
  submodules?: SubmodulesPolicy,
  extraEnv?: NodeJS.ProcessEnv
): void {
  cloneContexts.set(normalize(resolve(dir)), { repoUrl, submodules, extraEnv });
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
  const host = repo?.sshUrl.match(/^git@([^:]+):/)?.[1] || gitRemoteHost(url) || 'github.com';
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

/** Try a partial sparse clone for `subpath`; returns `false` (cleaning `tempDir`) to trigger the full fallback chain. */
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
    // Disable sparse-checkout if `subpath` or its ancestors contain symlinks.
    const lsTreeOpts = { ...gitOpts, env: { ...env, GIT_OPTIONAL_LOCKS: '0' } };
    const segments = subpath.split('/');
    const ancestors = segments
      .slice(0, -1)
      .map((_, index) => segments.slice(0, index + 1).join('/'));
    let hasSymlink = false;
    if (ancestors.length > 0) {
      // Check ancestors without `-r` so large sibling subtrees are never walked.
      const { stdout: ancestorTree } = await execFileAsync(
        'git',
        [
          ...SAFE_GIT_CONFIG_ARGS,
          '-C',
          tempDir,
          '--literal-pathspecs',
          'ls-tree',
          '-z',
          'HEAD',
          '--',
          ...ancestors,
        ],
        lsTreeOpts
      );
      hasSymlink = ancestorTree.split('\0').some((entry) => {
        if (!entry.startsWith('120000 ')) return false;
        return ancestors.includes(entry.slice(entry.indexOf('\t') + 1));
      });
    }
    if (!hasSymlink) {
      const { stdout: subpathTree } = await execFileAsync(
        'git',
        [
          ...SAFE_GIT_CONFIG_ARGS,
          '-C',
          tempDir,
          '--literal-pathspecs',
          'ls-tree',
          '-r',
          '-z',
          'HEAD',
          '--',
          subpath,
        ],
        lsTreeOpts
      );
      hasSymlink = subpathTree.split('\0').some((entry) => entry.startsWith('120000 '));
    }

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
    }
    // The clone used --no-checkout, even when sparse checkout was disabled.
    await execFileAsync('git', [...SAFE_GIT_CONFIG_ARGS, '-C', tempDir, 'checkout'], gitOpts);
    return true;
  } catch {
    await resetTempDir(tempDir);
    return false;
  }
}

async function cloneOrFetchSha(
  url: string,
  ref: string | undefined,
  tempDir: string,
  cloneOptions: string[],
  refCanBeSha: boolean,
  extraEnv?: NodeJS.ProcessEnv
): Promise<void> {
  try {
    await createGitClient(extraEnv).clone(url, tempDir, cloneOptions);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!refCanBeSha || !isMissingRefError(message)) throw error;
    await resetTempDir(tempDir);
    await cloneAtSha(url, ref!, tempDir, extraEnv);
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
  const tokenAuth = resolveTokenAuth(url);
  const sparseSubpath = normalizeSparseSubpath(options?.subpath);
  if (sparseSubpath && (await trySparseClone(url, tempDir, sparseSubpath, ref, tokenAuth?.env))) {
    recordCloneContext(tempDir, url, options?.submodules, tokenAuth?.env);
    return tempDir;
  }

  const cloneOptions = ref ? ['--depth', '1', '--branch', ref, '--'] : ['--depth', '1', '--'];
  const refCanBeSha = !!ref && isCommitSha(ref);
  const repo = parseGitHubRepoUrl(url);

  try {
    await createGitClient({
      ...tokenAuth?.env,
      GIT_ALLOW_PROTOCOL: TOP_LEVEL_GIT_PROTOCOLS,
    }).clone(url, tempDir, cloneOptions);
    recordCloneContext(tempDir, url, options?.submodules, tokenAuth?.env);
    return tempDir;
  } catch (cloneError) {
    let rawErrorMessage = cloneError instanceof Error ? cloneError.message : String(cloneError);
    let errorMessage = redactTokenAuth(rawErrorMessage, tokenAuth);
    let safeCause: unknown = errorMessage === rawErrorMessage ? cloneError : undefined;

    // Retry with bare-SHA fetch when `--branch` rejects a 40-char commit SHA.
    if (refCanBeSha && isMissingRefError(errorMessage)) {
      try {
        await resetTempDir(tempDir);
        await cloneAtSha(url, ref!, tempDir, tokenAuth?.env);
        recordCloneContext(tempDir, url, options?.submodules, tokenAuth?.env);
        return tempDir;
      } catch (shaError) {
        // The missing-ref error is expected for a SHA; report why the fetch itself failed.
        rawErrorMessage = shaError instanceof Error ? shaError.message : String(shaError);
        errorMessage = redactTokenAuth(rawErrorMessage, tokenAuth);
        safeCause = errorMessage === rawErrorMessage ? shaError : undefined;
      }
    }

    if (errorMessage.includes('block timeout') || errorMessage.includes('timed out')) {
      await removeDirQuietly(tempDir);
      throw diagnostics.SKILLS_GIT_CLONE_TIMEOUT({
        seconds: Math.round(CLONE_TIMEOUT_MS / 1000),
        cause: safeCause,
      });
    }

    const isAuthError = isAuthFailure(errorMessage);
    // Retry once without the injected env token so stale/wrong-scope tokens do not break public or ambient-auth clones.
    if (isAuthError && tokenAuth) {
      try {
        await resetTempDir(tempDir);
        await cloneOrFetchSha(url, ref, tempDir, cloneOptions, refCanBeSha, {
          GIT_ALLOW_PROTOCOL: TOP_LEVEL_GIT_PROTOCOLS,
        });
        recordCloneContext(tempDir, url, options?.submodules);
        return tempDir;
      } catch {
        // Fall through to gh CLI / SSH / authError below.
      }
    }

    if (isAuthError && repo && isGitHubHttpsCloneUrl(url)) {
      try {
        await resetTempDir(tempDir);
        if (await tryGhClone(repo, tempDir, ref)) {
          recordCloneContext(tempDir, url, options?.submodules);
          return tempDir;
        }
      } catch {
        // Fall through to SSH retry.
      }

      try {
        await resetTempDir(tempDir);
        const sshEnv = nonInteractiveSshEnv();
        await cloneOrFetchSha(repo.sshUrl, ref, tempDir, cloneOptions, refCanBeSha, sshEnv);
        recordCloneContext(tempDir, repo.sshUrl, options?.submodules, sshEnv);
        return tempDir;
      } catch {
        // Fall through to the targeted auth error below.
      }
    }

    await removeDirQuietly(tempDir);
    if (isAuthError) {
      throw authError(url, repo, errorMessage, safeCause);
    }
    throw diagnostics.SKILLS_GIT_CLONE_FAILED({ url, detail: errorMessage, cause: safeCause });
  }
}

/** Git tree SHA for a skill folder, following initialized submodules at their pinned commits. */
export async function getGitTreeHash(repoDir: string, skillPath: string): Promise<string | null> {
  const parts = skillPath.replace(/\\/g, '/').split('/').slice(0, -1);
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return null;

  let revision = 'HEAD';
  for (let depth = 0; depth <= MAX_SUBMODULE_DEPTH + 1; depth++) {
    if (parts.length === 0) return revParse(repoDir, `${revision}^{tree}`);

    const folder = parts.join('/');
    // Include ancestors so a gitlink is visible even if the skill is deeper inside it.
    const prefixes = parts.map((_, index) => parts.slice(0, index + 1).join('/'));
    const entries = await listTreePaths(repoDir, revision, prefixes, ['-d']);
    if (!entries) return null;
    const tree = entries.find((entry) => entry.path === folder && entry.mode === '040000');
    if (tree) return tree.sha;

    const gitlink = entries.find(
      (entry) =>
        entry.mode === '160000' && (folder === entry.path || folder.startsWith(`${entry.path}/`))
    );
    // Without a gitlink, keep the plain rev-parse result (for example a symlinked skill folder).
    if (!gitlink) return revParse(repoDir, `${revision}:${folder}`);

    const nextRepoDir = resolveContainedSubmoduleDir(repoDir, gitlink.path);
    // An uninitialized or symlink-escaping submodule must not resolve Git commands against the parent checkout.
    if (!nextRepoDir || (await getHeadCommit(nextRepoDir)) !== gitlink.sha) {
      return null;
    }
    repoDir = nextRepoDir;
    revision = gitlink.sha;
    parts.splice(0, gitlink.path.split('/').length);
  }
  return null;
}

export async function fetchSubmodules(
  repoDir: string,
  paths?: string[],
  {
    warnOnFailure = true,
    repoUrl,
    submodules,
  }: {
    warnOnFailure?: boolean;
    repoUrl?: string;
    submodules?: SubmodulesPolicy;
  } = {}
): Promise<boolean> {
  if (paths?.length === 0) {
    return true;
  }
  // Real clones always create `.git`; skip spawning `git submodule update` when
  // the cloned repository declares no `.gitmodules`.
  if (existsSync(join(repoDir, '.git')) && !existsSync(join(repoDir, '.gitmodules'))) {
    return true;
  }
  try {
    const ctx = cloneContexts.get(normalize(resolve(repoDir)));
    const extraEnv = ctx?.extraEnv;
    const policy = submodules ?? ctx?.submodules ?? defaultSubmodulesPolicy;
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
    if (policy === 'all') {
      const batches: string[][] = [];
      if (paths) {
        for (let start = 0; start < paths.length; start += SUBMODULE_PATH_BATCH) {
          batches.push(['--', ...paths.slice(start, start + SUBMODULE_PATH_BATCH)]);
        }
      } else {
        batches.push([]);
      }
      for (const batch of batches) {
        await git.submoduleUpdate(['--init', '--recursive', '--depth', '1', ...batch]);
      }
      return true;
    }
    const effectiveUrl =
      repoUrl ??
      ctx?.repoUrl ??
      (await git.raw(['config', '--local', '--get', 'remote.origin.url']).catch(() => '')).trim();
    const repoHost = effectiveUrl ? gitRemoteHost(effectiveUrl) : null;
    await updateSameHostSubmodules(git, repoDir, repoHost, 0, paths, extraEnv);
    return true;
  } catch {
    if (warnOnFailure) {
      warn(diagnostics.SKILLS_SUBMODULE_FETCH_FAILED());
    }
    return false;
  }
}

export async function listCloneLinks(
  repoDir: string
): Promise<{ submodules: string[]; symlinks: string[] } | null> {
  try {
    const git = createGitClient();
    await git.cwd(repoDir);
    const tree = await git.raw(['ls-tree', '-r', '-z', '--full-tree', 'HEAD']);
    const submodules: string[] = [];
    const symlinks: string[] = [];
    for (const entry of tree.split('\0')) {
      if (entry.startsWith('160000 ')) {
        submodules.push(entry.slice(entry.indexOf('\t') + 1));
      } else if (entry.startsWith('120000 ')) {
        symlinks.push(entry.slice(entry.indexOf('\t') + 1));
      }
    }
    return { submodules, symlinks };
  } catch {
    return null;
  }
}

export async function listMappedSubmodulePaths(repoDir: string): Promise<string[]> {
  try {
    const git = createGitClient();
    await git.cwd(repoDir);
    const config = await git.raw([
      'config',
      '--file',
      '.gitmodules',
      '--null',
      '--get-regexp',
      '^submodule\\..*\\.path$',
    ]);
    return config
      .split('\0')
      .filter((entry) => entry.includes('\n'))
      .map((entry) => entry.slice(entry.indexOf('\n') + 1));
  } catch {
    return [];
  }
}

export async function getHeadMetadata(repoDir: string) {
  const output = await execGitInRepo(repoDir, ['log', '-1', '--format=%H %ct', 'HEAD']).catch(
    () => ''
  );
  const match = /^([0-9a-f]{40}) ([0-9]+)$/.exec(output.trim());
  if (!match) return null;
  const time = Number(match[2]) * 1000;
  return Number.isSafeInteger(time) ? { sha: match[1]!, time } : null;
}

/** The commit checked out in a cloned repository, or null when it cannot be read. */
export function getHeadCommit(repoDir: string): Promise<string | null> {
  return revParse(repoDir, 'HEAD^{commit}');
}

/** Branch and tag names on a remote from one `git ls-remote`; `null` when the remote cannot be read. */
export async function listRemoteRefNames(url: string): Promise<Set<string> | null> {
  if (/^ext::/i.test(url)) return null;
  try {
    assertSafeGitArg(url, 'URL', url);
  } catch {
    return null;
  }

  const tokenAuth = resolveTokenAuth(url);
  try {
    const { stdout } = await execFileAsync('git', ['ls-remote', '--heads', '--tags', '--', url], {
      encoding: 'utf8',
      timeout: Math.min(CLONE_TIMEOUT_MS, 15_000),
      maxBuffer: 64 * 1024 * 1024,
      env: {
        ...gitEnvForOtherRepo(),
        ...tokenAuth?.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_ALLOW_PROTOCOL: TOP_LEVEL_GIT_PROTOCOLS,
        LC_ALL: 'C',
      },
    });
    const names = new Set<string>();
    for (const line of stdout.split(/\r?\n/)) {
      // Peeled tag lines (`refs/tags/x^{}`) repeat a tag name that is already listed.
      const match = line.match(/^[0-9a-f]{40}\trefs\/(?:heads|tags)\/(.+?)(?:\^\{\})?$/i);
      if (match) names.add(match[1]!);
    }
    return names;
  } catch {
    return null;
  }
}

/** Resolve tip commit SHA via `git ls-remote` without cloning; returns `null` to fall back to `cloneRepo()`. */
export async function getRemoteHeadCommit(url: string, ref?: string): Promise<string | null> {
  if (/^ext::/i.test(url)) return null;
  try {
    assertSafeGitArg(url, 'URL', url);
    if (ref !== undefined) {
      assertSafeGitArg(ref, 'ref', url);
      // Reject fnmatch globs passed to `git ls-remote`.
      if (/[*?[\]]/.test(ref)) return null;
    }
  } catch {
    return null;
  }

  const patterns = ref
    ? [`refs/heads/${ref}`, `refs/tags/${ref}`, `refs/tags/${ref}^{}`]
    : ['HEAD'];
  const tokenAuth = resolveTokenAuth(url);
  try {
    const { stdout } = await execFileAsync('git', ['ls-remote', '--', url, ...patterns], {
      encoding: 'utf8',
      timeout: Math.min(CLONE_TIMEOUT_MS, 15_000),
      env: {
        ...gitEnvForOtherRepo(),
        ...tokenAuth?.env,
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
    // Defer to git clone when a branch and tag share a name with different commits.
    if (branch && tagSha && branch.sha !== tagSha) return null;
    return branch?.sha ?? tagSha ?? null;
  } catch {
    return null;
  }
}

async function listTreePaths(
  repoDir: string,
  revision: string,
  paths: string[],
  flags: string[] = []
): Promise<Array<{ mode: string; sha: string; path: string }> | null> {
  try {
    const stdout = await execGitInRepo(repoDir, [
      '--literal-pathspecs',
      'ls-tree',
      '-z',
      '--full-tree',
      ...flags,
      revision,
      '--',
      ...paths,
    ]);
    return stdout.split('\0').flatMap((entry) => {
      const tab = entry.indexOf('\t');
      const [mode, , sha] = entry.slice(0, tab).split(' ');
      return tab >= 0 && mode && sha ? [{ mode, sha, path: entry.slice(tab + 1) }] : [];
    });
  } catch {
    return null;
  }
}

/** A worktree can be incomplete, so verify absence against its Git tree. */
export async function isGitPathMissing(repoDir: string, path: string): Promise<boolean> {
  const parts = path.split('/');
  const prefixes = parts.map((_, index) => parts.slice(0, index + 1).join('/'));
  const entries = await listTreePaths(repoDir, 'HEAD', prefixes);
  // Treat submodule (160000) or symlink (120000) ancestors as potentially containing `path`.
  return (
    entries?.every(
      (entry) =>
        entry.path !== path &&
        !((entry.mode === '160000' || entry.mode === '120000') && path.startsWith(`${entry.path}/`))
    ) ?? false
  );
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
  // Guard against deleting paths outside tmpdir.
  const normalizedDir = normalize(resolve(dir));
  const normalizedTmpDir = normalize(resolve(tmpdir()));
  if (!normalizedDir.startsWith(normalizedTmpDir + sep) && normalizedDir !== normalizedTmpDir) {
    throw diagnostics.SKILLS_CLEANUP_OUTSIDE_TEMP_DIR();
  }

  cloneContexts.delete(normalizedDir);
  await unmarkClone(dir);
  await rm(dir, { recursive: true, force: true });
}

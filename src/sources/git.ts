import { simpleGit } from 'simple-git';
import { join, normalize, resolve, sep } from 'path';
import { existsSync } from 'fs';
import { mkdtemp, mkdir, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { diagnostics } from '../diagnostics.ts';
import { isGitHubHost } from './github-host.ts';
import { markClone, unmarkClone } from './clone-marker.ts';

const DEFAULT_CLONE_TIMEOUT_MS = 300_000; // 5 minutes
const NETWORK_GIT_PROTOCOLS = 'https:http:ssh:git';
// Top-level clones keep `file` so explicit local sources and user Git config
// (e.g. `url.<base>.insteadOf` pointing at a local mirror) keep working.
// Submodules get it only on explicit caller opt-in and `gh` never does: an
// untrusted repository must not be able to clone local repositories through
// `.gitmodules`.
const TOP_LEVEL_GIT_PROTOCOLS = `${NETWORK_GIT_PROTOCOLS}:file`;
const CLONE_TIMEOUT_MS = (() => {
  const raw = process.env.SKILLS_CLONE_TIMEOUT_MS;
  if (!raw) return DEFAULT_CLONE_TIMEOUT_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_CLONE_TIMEOUT_MS;
})();
const execFileAsync = promisify(execFile);

/**
 * Whether a ref is a full 40-character Git commit SHA.
 *
 * Used only to decide whether the commit-SHA fetch fallback is worth attempting
 * after a `--branch` clone fails. The fetch-by-SHA protocol requires the full
 * 40-char SHA; abbreviated SHAs are rejected by the server, so they are not
 * matched here. Branch and tag detection is never inferred from the string:
 * `--branch` is always tried first, so any real branch or tag (including a
 * hex-looking name like "deadbeef" or a 40-char-hex name) resolves correctly
 * before the SHA fallback is ever considered.
 */
export function isCommitSha(ref: string): boolean {
  return /^[0-9a-f]{40}$/i.test(ref);
}

/**
 * Whether a clone or fetch error means the requested ref does not exist as a
 * branch or tag. `git clone --branch <sha>` fails this way because `--branch`
 * only accepts branch or tag names, never a bare commit SHA.
 *
 * These messages come from the git client and the server `upload-pack`, not from
 * the host, so they are identical across GitHub, GitLab, self-hosted git, and
 * `gh` (which wraps git). Verified on git 2.53. The variants cover the different
 * code paths a missing ref can surface through:
 *   - `clone --branch <ref>`            -> "Remote branch <ref> not found in upstream origin"
 *   - GitHub shorthand fetch path       -> "couldn't find remote ref <ref>"
 *   - server-side fetch by SHA rejected -> "upload-pack: not our ref <ref>"
 */
export function isMissingRefError(message: string): boolean {
  return (
    /Remote branch .* not found in upstream origin/i.test(message) ||
    /couldn't find remote ref/i.test(message) ||
    /upload-pack: not our ref/i.test(message)
  );
}

/**
 * Reject clone URLs and refs that Git could parse as options or that carry
 * control characters. Clone arguments also get a `--` separator; this check is
 * the second layer and fails early with a clear error.
 */
function assertSafeGitArg(value: string, label: 'URL' | 'ref', url: string): void {
  if (value === '' || value.startsWith('-') || /[\u0000-\u001f\u007f]/.test(value)) {
    throw diagnostics.SKILLS_GIT_CLONE_FAILED({ url, detail: `Refusing unsafe git ${label}` });
  }
}

/**
 * Clone a repository pinned to a specific commit SHA.
 *
 * `git clone --branch` cannot target a bare SHA, and a `--depth 1` clone does
 * not contain arbitrary commits. Instead, init an empty repo and fetch only the
 * requested commit, then check it out. This requires the server to allow
 * fetching reachable commits by SHA (`uploadpack.allowReachableSHA1InWant`),
 * which GitHub and GitLab.com both enable. If the server rejects it, the caller
 * falls back to the standard error handling.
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

interface GitHubRepoInfo {
  owner: string;
  repo: string;
  slug: string;
  sshUrl: string;
}

/** GitHub owners cannot start with `-`, and repo names cannot be `.` or `..`. */
function isSafeGitHubName(owner: string, repo: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(owner) && /^(?!\.\.?$)[A-Za-z0-9._-]+$/.test(repo);
}

export function parseGitHubRepoUrl(url: string): GitHubRepoInfo | null {
  const sshMatch = url.match(/^git@([^:]+):([^/]+)\/([^/]+?)(?:\.git)?$/i);
  if (sshMatch && isGitHubHost(sshMatch[1]!)) {
    const host = sshMatch[1]!;
    const owner = sshMatch[2]!;
    const repo = sshMatch[3]!;
    if (!isSafeGitHubName(owner, repo)) return null;
    return {
      owner,
      repo,
      slug: `${owner}/${repo}`,
      sshUrl: `git@${host}:${owner}/${repo}.git`,
    };
  }

  try {
    const parsed = new URL(url);
    if (!isGitHubHost(parsed.host)) return null;

    const match = parsed.pathname.match(/^\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
    if (!match) return null;

    const owner = match[1]!;
    const repo = match[2]!;
    if (!isSafeGitHubName(owner, repo)) return null;
    return {
      owner,
      repo,
      slug: `${owner}/${repo}`,
      sshUrl: `git@${parsed.host}:${owner}/${repo}.git`,
    };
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

export function isGitHubSsoAuthError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('saml sso') ||
    lower.includes('enforced sso') ||
    lower.includes('enabled or enforced saml') ||
    lower.includes('re-authorize the oauth application')
  );
}

function isAuthFailure(message: string): boolean {
  return (
    message.includes('Authentication failed') ||
    message.includes('could not read Username') ||
    message.includes('Permission denied') ||
    message.includes('Repository not found') ||
    message.includes('requested URL returned error: 403') ||
    isGitHubSsoAuthError(message)
  );
}

function createGitClient(extraEnv?: NodeJS.ProcessEnv) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: NETWORK_GIT_PROTOCOLS,
    // When git-lfs IS installed, tell it not to download LFS content
    // during checkout. See #952 for context and empirical impact.
    GIT_LFS_SKIP_SMUDGE: '1',
    // isMissingRefError and isAuthFailure match git's English messages. A
    // translated git (e.g. LANG=de_DE.UTF-8) would skip the commit-SHA and
    // auth fallbacks, so force untranslated output. LC_ALL=C also overrides
    // LANGUAGE and LC_MESSAGES. See #2505.
    LC_ALL: 'C',
    ...extraEnv,
  };

  const git = simpleGit({
    timeout: { block: CLONE_TIMEOUT_MS },
    // When git-lfs is NOT installed, GIT_LFS_SKIP_SMUDGE has no effect —
    // git sees `filter=lfs` in .gitattributes, tries to run
    // `git-lfs filter-process`, and aborts the checkout with:
    //   git-lfs filter-process: git-lfs: command not found
    //   fatal: the remote end hung up unexpectedly
    //   warning: Clone succeeded, but checkout failed.
    // Overriding filter.lfs.* at the command level disables the filter
    // entirely for this clone, so checkout succeeds regardless of whether
    // git-lfs is installed. LFS-tracked files are left as ~130-byte
    // pointer files, which the skills installer doesn't read anyway
    // (skills are plain text — HTML/MD/JSON — never LFS-tracked).
    //
    // Reported downstream: heygen-com/hyperframes#407.
    //
    // Windows checks a path against MAX_PATH (260 chars) unless long paths are
    // enabled. Git opts in per-invocation with core.longpaths, and the option
    // has to reach every command that writes the working tree: CLONE checks
    // out in-process, while the commit-SHA fallback checks out FETCH_HEAD in a
    // separate invocation. Setting it here covers both because simple-git
    // prefixes every command with the instance config.
    //
    // Reported downstream: vercel-labs/skills#2613.
    config: [
      'filter.lfs.required=false',
      'filter.lfs.smudge=',
      'filter.lfs.clean=',
      'filter.lfs.process=',
      'core.longpaths=true',
    ],
    // simple-git rejects Git options and environment variables that can run
    // commands. Only the flags below are enabled, and each is needed for a
    // value that is hard-coded here or inherited from the caller's own
    // environment; the clone URL and ref can never reach them (they are
    // validated and follow a `--` separator).
    //   Filter: the hard-coded `filter.lfs.*` overrides above.
    //   SshCommand: the hard-coded GIT_SSH_COMMAND SSH fallback.
    //   AskPass, Editor, Pager, GitProxy, CredentialHelper, ConfigEnvCount,
    //   ConfigPaths: inherited environment (credentials, proxies, ...).
    //   UrlRewrite, ProtocolOverride: only so caller-controlled GIT_CONFIG_*
    //   values such as `url.<base>.insteadOf` and `protocol.file.allow` keep
    //   working. Clone URLs and refs can never set them.
    // Pack, Exec, TemplateDir, HooksPath, Submodule, Alias and the other
    // argv-only flags stay disabled.
    // Calling `.env()` below replaces simple-git's normally inherited process
    // environment. Preserve that existing Git behavior for credentials,
    // configuration, SSH, proxies, editors, pagers, and related tooling. These
    // allowances apply only to trusted environment variables already controlled
    // by the caller (plus the hard-coded SSH fallback). This client is used only
    // for clone with fixed options; the clone URL and ref cannot configure them.
    //
    // simple-git v4 also strips or rejects Git-related variables (GIT_*,
    // PAGER, SSH_ASKPASS, ...) unless they are listed in allowEnvironment.
    // Allow every variable we pass so the inherited environment reaches git
    // unchanged, as it did with v3.
    allowEnvironment: Object.keys(env),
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
    },
  });

  git.env(env);

  return git;
}

async function resetTempDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true }).catch(() => {});
  await mkdir(dir, { recursive: true });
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
  return /(?:^|')protocol\.file\.allow=always(?:'|$)/i.test(env.GIT_CONFIG_PARAMETERS ?? '');
}

async function initializeSubmodules(repoDir: string, extraEnv?: NodeJS.ProcessEnv): Promise<void> {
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
    });
    await git.cwd(repoDir);
    await git.submoduleUpdate(['--init', '--recursive', '--depth', '1']);
  } catch {
    console.warn(
      'Warning: failed to initialize Git submodules; installed skills may be incomplete.'
    );
  }
}

async function tryGhClone(repo: GitHubRepoInfo, tempDir: string, ref?: string): Promise<boolean> {
  let cloneTarget = repo.slug;
  const host = repo.sshUrl.match(/^git@([^:]+):/)?.[1] || 'github.com';

  try {
    const { stdout, stderr } = await execFileAsync('gh', ['auth', 'status', '-h', host], {
      timeout: 5000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    const statusOutput = `${stdout}${stderr}`;
    if (/Git operations protocol:\s+ssh/i.test(statusOutput)) {
      cloneTarget = repo.sshUrl;
    }
  } catch {
    return false;
  }

  const gitFlags = ref ? ['--depth=1', '--branch', ref] : ['--depth=1'];
  await execFileAsync('gh', ['repo', 'clone', cloneTarget, tempDir, '--', ...gitFlags], {
    timeout: CLONE_TIMEOUT_MS,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_ALLOW_PROTOCOL: NETWORK_GIT_PROTOCOLS,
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

const REMOTE_GIT_URL_RE = /^(?:https?:\/\/|ssh:\/\/|git@)/i;

function normalizeSparseSubpath(subpath: string | undefined): string | null {
  if (!subpath) return null;
  const trimmed = subpath.replace(/^\/+|\/+$/g, '');
  if (
    !trimmed ||
    trimmed.includes('\\') ||
    trimmed.startsWith('-') ||
    /[\u0000-\u001f\u007f]/.test(trimmed) ||
    trimmed.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
  ) {
    return null;
  }
  return trimmed;
}

const SAFE_GIT_CONFIG_ARGS = [
  '-c',
  'filter.lfs.required=false',
  '-c',
  'filter.lfs.smudge=',
  '-c',
  'filter.lfs.clean=',
  '-c',
  'filter.lfs.process=',
  '-c',
  'core.longpaths=true',
] as const;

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
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: TOP_LEVEL_GIT_PROTOCOLS,
    GIT_LFS_SKIP_SMUDGE: '1',
    LC_ALL: 'C',
    ...extraEnv,
  };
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
    await execFileAsync('git', cloneArgs, {
      encoding: 'utf8',
      timeout: CLONE_TIMEOUT_MS,
      env,
    });
    // Check if the subpath (or any ancestor segment of it) contains symlinks;
    // if so, disable sparse-checkout so sibling symlink targets resolve cleanly.
    const segments = subpath.split('/');
    const pathSpecs = segments.map((_, i) => segments.slice(0, i + 1).join('/'));
    const { stdout: treeOut } = await execFileAsync(
      'git',
      ['-C', tempDir, '--literal-pathspecs', 'ls-tree', '-r', '-z', 'HEAD', '--', ...pathSpecs],
      {
        encoding: 'utf8',
        timeout: CLONE_TIMEOUT_MS,
        env: { ...env, GIT_OPTIONAL_LOCKS: '0' },
      }
    );
    const hasSymlink = treeOut.split('\0').some((entry) => entry.startsWith('120000 '));
    if (hasSymlink) {
      await execFileAsync(
        'git',
        [...SAFE_GIT_CONFIG_ARGS, '-C', tempDir, 'sparse-checkout', 'disable'],
        {
          encoding: 'utf8',
          timeout: CLONE_TIMEOUT_MS,
          env,
        }
      );
    } else {
      await execFileAsync(
        'git',
        [...SAFE_GIT_CONFIG_ARGS, '-C', tempDir, 'sparse-checkout', 'set', '--cone', '--', subpath],
        {
          encoding: 'utf8',
          timeout: CLONE_TIMEOUT_MS,
          env,
        }
      );
      await execFileAsync('git', [...SAFE_GIT_CONFIG_ARGS, '-C', tempDir, 'checkout'], {
        encoding: 'utf8',
        timeout: CLONE_TIMEOUT_MS,
        env,
      });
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
  options?: { subpath?: string }
): Promise<string> {
  const tempDir = await cloneIntoTempDir(url, ref, options);
  await markClone(tempDir);
  return tempDir;
}

async function cloneIntoTempDir(
  url: string,
  ref?: string,
  options?: { subpath?: string }
): Promise<string> {
  if (/^ext::/i.test(url)) {
    throw diagnostics.SKILLS_UNSUPPORTED_GIT_TRANSPORT({ transport: 'ext' });
  }

  assertSafeGitArg(url, 'URL', url);
  if (ref !== undefined) assertSafeGitArg(ref, 'ref', url);

  const tempDir = await mkdtemp(join(tmpdir(), 'skills-'));
  const sparseSubpath = normalizeSparseSubpath(options?.subpath);
  if (sparseSubpath && (await trySparseClone(url, tempDir, sparseSubpath, ref))) {
    await initializeSubmodules(tempDir);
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
    await initializeSubmodules(tempDir);
    return tempDir;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);

    // `--branch` cannot target a bare commit SHA. If the ref is a full SHA and
    // the clone failed because the ref was not a branch or tag, retry by
    // fetching the commit directly. This runs only after `--branch` fails, so a
    // real branch or tag (any name) is always resolved first.
    if (refCanBeSha && isMissingRefError(errorMessage)) {
      try {
        await resetTempDir(tempDir);
        await cloneAtSha(url, ref!, tempDir);
        await initializeSubmodules(tempDir);
        return tempDir;
      } catch {
        // Fall through to the standard error handling below.
      }
    }

    const isTimeout = errorMessage.includes('block timeout') || errorMessage.includes('timed out');
    const isAuthError = isAuthFailure(errorMessage);

    if (isTimeout) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      throw diagnostics.SKILLS_GIT_CLONE_TIMEOUT({
        seconds: Math.round(CLONE_TIMEOUT_MS / 1000),
        cause: error,
      });
    }

    if (isAuthError && repo && isGitHubHttpsCloneUrl(url)) {
      try {
        await resetTempDir(tempDir);
        if (await tryGhClone(repo, tempDir, ref)) {
          await initializeSubmodules(tempDir);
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
          await initializeSubmodules(tempDir, sshEnv);
        } catch (sshError) {
          const sshMessage = sshError instanceof Error ? sshError.message : String(sshError);
          if (refCanBeSha && isMissingRefError(sshMessage)) {
            await resetTempDir(tempDir);
            await cloneAtSha(repo.sshUrl, ref!, tempDir, sshEnv);
            await initializeSubmodules(tempDir, sshEnv);
          } else {
            throw sshError;
          }
        }
        return tempDir;
      } catch {
        // Fall through to the targeted auth error below.
      }
    }

    await rm(tempDir, { recursive: true, force: true }).catch(() => {});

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
export async function getGitTreeHash(repoDir: string, skillPath: string): Promise<string | null> {
  const normalizedPath = skillPath.replace(/\\/g, '/');
  const segments = normalizedPath.split('/');
  segments.pop();
  const folderPath = segments.join('/');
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
        ...process.env,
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
  const prefixes = parts.map((_, i) => parts.slice(0, i + 1).join('/'));
  try {
    const { stdout } = await execFileAsync(
      'git',
      [
        '-C',
        repoDir,
        '--literal-pathspecs',
        'ls-tree',
        '-z',
        '--full-tree',
        'HEAD',
        '--',
        ...prefixes,
      ],
      {
        encoding: 'utf8',
        timeout: CLONE_TIMEOUT_MS,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      }
    );
    return !stdout.split('\0').some((entry) => {
      const entryPath = entry.slice(entry.indexOf('\t') + 1);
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
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(
        'git',
        ['-C', repoDir, 'rev-parse', '--verify', '--end-of-options', revision],
        {
          encoding: 'utf8',
          timeout: CLONE_TIMEOUT_MS,
          env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
        },
        (error, output) => {
          if (error) reject(error);
          else resolve(output);
        }
      );
    });
    const hash = stdout.trim();
    return /^[0-9a-f]{40}$/i.test(hash) ? hash.toLowerCase() : null;
  } catch {
    return null;
  }
}

export async function cleanupTempDir(dir: string): Promise<void> {
  // Validate that the directory path is within tmpdir to prevent deletion of arbitrary paths
  const normalizedDir = normalize(resolve(dir));
  const normalizedTmpDir = normalize(resolve(tmpdir()));

  if (!normalizedDir.startsWith(normalizedTmpDir + sep) && normalizedDir !== normalizedTmpDir) {
    throw diagnostics.SKILLS_CLEANUP_OUTSIDE_TEMP_DIR();
  }

  await unmarkClone(dir);
  await rm(dir, { recursive: true, force: true });
}

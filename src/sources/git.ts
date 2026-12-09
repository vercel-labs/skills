import { simpleGit } from 'simple-git';
import { join, normalize, resolve, sep } from 'path';
import { mkdtemp, mkdir, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { execFile, type ExecFileOptions } from 'child_process';
import { diagnostics as D } from '../diagnostics.ts';
import { isGitHubHost } from './github-host.ts';
import { markClone, unmarkClone } from './clone-marker.ts';

const NET_PROTO = 'https:http:ssh:git';
const TOP_PROTO = `${NET_PROTO}:file`;
const CLONE_TIMEOUT_MS = (() => {
  const n = Number.parseInt(process.env.SKILLS_CLONE_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : 300_000;
})();
const GIT_CONFIG =
  'filter.lfs.required=false,filter.lfs.smudge=,filter.lfs.clean=,filter.lfs.process=,core.longpaths=true'.split(
    ','
  );
const UNSAFE_FLAGS = Object.fromEntries(
  'AskPass,ConfigEnvCount,ConfigPaths,CredentialHelper,Editor,Filter,GitProxy,Pager,SshCommand,ProtocolOverride,UrlRewrite'
    .split(',')
    .map((k) => [`allowUnsafe${k}`, true])
);
type GitHubRepoInfo = { owner: string; repo: string; slug: string; sshUrl: string };

const rmDir = (d: string) => rm(d, { recursive: true, force: true }).catch(() => {});
const resetDir = async (d: string) => {
  await rmDir(d);
  await mkdir(d, { recursive: true });
};
const execOut = (cmd: string, args: string[], opts: ExecFileOptions) =>
  new Promise<{ stdout: string; stderr: string }>((res, rej) =>
    execFile(cmd, args, opts, (err, stdout, stderr) =>
      err ? rej(err) : res({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    )
  );
const execGit = (repoDir: string, args: string[], extraEnv?: NodeJS.ProcessEnv) =>
  execOut('git', ['-C', repoDir, ...args], {
    encoding: 'utf8',
    timeout: CLONE_TIMEOUT_MS,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', ...extraEnv },
  });

export const isCommitSha = (ref: string): boolean => /^[0-9a-f]{40}$/i.test(ref);
export const isMissingRefError = (message: string): boolean =>
  /Remote branch .* not found in upstream origin|couldn't find remote ref|upload-pack: not our ref/i.test(
    message
  );
export const isGitHubSsoAuthError = (message: string): boolean =>
  /saml sso|enforced sso|enabled or enforced saml|re-authorize the oauth application/i.test(
    message
  );
const isAuthFailure = (msg: string) =>
  /Authentication failed|could not read Username|Permission denied|Repository not found|requested URL returned error: 403/.test(
    msg
  ) || isGitHubSsoAuthError(msg);

function assertSafeGitArg(value: string, label: 'URL' | 'ref', url: string) {
  if (!value || value.startsWith('-') || /[\u0000-\u001f\u007f]/.test(value))
    throw D.SKILLS_GIT_CLONE_FAILED({ url, detail: `Refusing unsafe git ${label}` });
}

const makeRepo = (host: string, owner: string, repo: string): GitHubRepoInfo | null =>
  /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(owner) && /^(?!\.\.?$)[A-Za-z0-9._-]+$/.test(repo)
    ? { owner, repo, slug: `${owner}/${repo}`, sshUrl: `git@${host}:${owner}/${repo}.git` }
    : null;

export function parseGitHubRepoUrl(url: string): GitHubRepoInfo | null {
  const ssh = url.match(/^git@([^:]+):([^/]+)\/([^/]+?)(?:\.git)?$/i);
  if (ssh && isGitHubHost(ssh[1]!)) return makeRepo(ssh[1]!, ssh[2]!, ssh[3]!);
  try {
    const u = new URL(url);
    const m = isGitHubHost(u.host) && u.pathname.match(/^\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
    return m ? makeRepo(u.host, m[1]!, m[2]!) : null;
  } catch {
    return null;
  }
}

export function isGitHubHttpsCloneUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && isGitHubHost(u.host);
  } catch {
    return false;
  }
}

function createGitClient(extraEnv?: NodeJS.ProcessEnv) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: NET_PROTO,
    GIT_LFS_SKIP_SMUDGE: '1',
    LC_ALL: 'C',
    ...extraEnv,
  };
  return simpleGit({
    timeout: { block: CLONE_TIMEOUT_MS },
    config: GIT_CONFIG,
    allowEnvironment: Object.keys(env),
    unsafe: UNSAFE_FLAGS,
  }).env(env);
}

async function cloneAtSha(url: string, sha: string, dir: string, extraEnv?: NodeJS.ProcessEnv) {
  assertSafeGitArg(url, 'URL', url);
  if (!isCommitSha(sha))
    throw D.SKILLS_GIT_CLONE_FAILED({ url, detail: 'Refusing unsafe git ref' });
  const git = createGitClient({ ...extraEnv, GIT_ALLOW_PROTOCOL: TOP_PROTO });
  await git.cwd(dir);
  await git.init();
  await git.raw(['remote', 'add', '--', 'origin', url]);
  await git.fetch(['--depth', '1', 'origin', sha]);
  await git.checkout('FETCH_HEAD');
}

function hasFileProtoOptIn(env: NodeJS.ProcessEnv): boolean {
  const count = Number.parseInt(env.GIT_CONFIG_COUNT ?? '', 10);
  if (Number.isFinite(count))
    for (let i = 0; i < Math.min(count, 1000); i++)
      if (
        env[`GIT_CONFIG_KEY_${i}`]?.toLowerCase() === 'protocol.file.allow' &&
        env[`GIT_CONFIG_VALUE_${i}`]?.toLowerCase() === 'always'
      )
        return true;
  return /(?:^|')protocol\.file\.allow=always(?:'|$)/i.test(env.GIT_CONFIG_PARAMETERS ?? '');
}

async function finishClone(dir: string, extraEnv?: NodeJS.ProcessEnv): Promise<string> {
  try {
    const allow = hasFileProtoOptIn({ ...process.env, ...extraEnv });
    const git = createGitClient({ ...extraEnv, GIT_ALLOW_PROTOCOL: allow ? TOP_PROTO : NET_PROTO });
    await git.cwd(dir);
    await git.submoduleUpdate(['--init', '--recursive', '--depth', '1']);
  } catch {
    console.warn(
      'Warning: failed to initialize Git submodules; installed skills may be incomplete.'
    );
  }
  return dir;
}

async function tryGhClone(repo: GitHubRepoInfo, dir: string, ref?: string): Promise<boolean> {
  let target = repo.slug;
  const host = repo.sshUrl.match(/^git@([^:]+):/)?.[1] || 'github.com';
  const baseEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  try {
    const { stdout, stderr } = await execOut('gh', ['auth', 'status', '-h', host], {
      timeout: 5000,
      env: baseEnv,
    });
    if (/Git operations protocol:\s+ssh/i.test(`${stdout}${stderr}`)) target = repo.sshUrl;
  } catch {
    return false;
  }
  const flags = ref ? ['--depth=1', '--branch', ref] : ['--depth=1'];
  await execOut('gh', ['repo', 'clone', target, dir, '--', ...flags], {
    timeout: CLONE_TIMEOUT_MS,
    env: { ...baseEnv, GIT_ALLOW_PROTOCOL: NET_PROTO },
  });
  return true;
}

export async function cloneRepo(url: string, ref?: string): Promise<string> {
  const dir = await cloneIntoTempDir(url, ref);
  await markClone(dir);
  return dir;
}

async function cloneIntoTempDir(url: string, ref?: string): Promise<string> {
  if (/^ext::/i.test(url)) throw D.SKILLS_UNSUPPORTED_GIT_TRANSPORT({ transport: 'ext' });
  assertSafeGitArg(url, 'URL', url);
  if (ref !== undefined) assertSafeGitArg(ref, 'ref', url);

  const dir = await mkdtemp(join(tmpdir(), 'skills-'));
  const opts = ref ? ['--depth', '1', '--branch', ref, '--'] : ['--depth', '1', '--'];
  const canSha = !!ref && isCommitSha(ref);
  const repo = parseGitHubRepoUrl(url);
  try {
    await createGitClient({ GIT_ALLOW_PROTOCOL: TOP_PROTO }).clone(url, dir, opts);
    return await finishClone(dir);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (canSha && isMissingRefError(msg)) {
      try {
        await resetDir(dir);
        await cloneAtSha(url, ref!, dir);
        return await finishClone(dir);
      } catch {}
    }
    if (msg.includes('block timeout') || msg.includes('timed out')) {
      await rmDir(dir);
      throw D.SKILLS_GIT_CLONE_TIMEOUT({
        seconds: Math.round(CLONE_TIMEOUT_MS / 1000),
        cause: error,
      });
    }
    const auth = isAuthFailure(msg);
    if (auth && repo && isGitHubHttpsCloneUrl(url)) {
      try {
        await resetDir(dir);
        if (await tryGhClone(repo, dir, ref)) return await finishClone(dir);
      } catch {}
      try {
        await resetDir(dir);
        const sshEnv = { GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes' };
        try {
          await createGitClient(sshEnv).clone(repo.sshUrl, dir, opts);
        } catch (e) {
          if (!canSha || !isMissingRefError(e instanceof Error ? e.message : String(e))) throw e;
          await resetDir(dir);
          await cloneAtSha(repo.sshUrl, ref!, dir, sshEnv);
        }
        return await finishClone(dir, sshEnv);
      } catch {}
    }
    await rmDir(dir);
    if (auth) {
      const host = repo?.sshUrl.match(/^git@([^:]+):/)?.[1] || 'github.com';
      throw repo && isGitHubSsoAuthError(msg)
        ? D.SKILLS_GIT_SAML_SSO_BLOCKED({ url, sshUrl: repo.sshUrl, host, cause: error })
        : D.SKILLS_GIT_AUTH_FAILED({ url, sshUrl: repo?.sshUrl, host, cause: error });
    }
    throw D.SKILLS_GIT_CLONE_FAILED({ url, detail: msg, cause: error });
  }
}

export const getGitTreeHash = (repoDir: string, skillPath: string): Promise<string | null> => {
  const folder = skillPath.replace(/\\/g, '/').split('/').slice(0, -1).join('/');
  return revParse(repoDir, folder ? `HEAD:${folder}` : 'HEAD^{tree}');
};
export const getHeadCommit = (repoDir: string): Promise<string | null> =>
  revParse(repoDir, 'HEAD^{commit}');

export async function isGitPathMissing(repoDir: string, path: string): Promise<boolean> {
  const prefixes = path.split('/').map((_, i, a) => a.slice(0, i + 1).join('/'));
  try {
    const { stdout } = await execGit(repoDir, [
      '--literal-pathspecs',
      'ls-tree',
      '-z',
      '--full-tree',
      'HEAD',
      '--',
      ...prefixes,
    ]);
    return !stdout.split('\0').some((e) => {
      const p = e.slice(e.indexOf('\t') + 1);
      return p === path || (/^1[26]0000 /.test(e) && path.startsWith(`${p}/`));
    });
  } catch {
    return false;
  }
}

async function revParse(repoDir: string, rev: string): Promise<string | null> {
  try {
    const { stdout } = await execGit(repoDir, ['rev-parse', '--verify', '--end-of-options', rev], {
      GIT_TERMINAL_PROMPT: '0',
    });
    const hash = stdout.trim();
    return /^[0-9a-f]{40}$/i.test(hash) ? hash.toLowerCase() : null;
  } catch {
    return null;
  }
}

export async function cleanupTempDir(dir: string): Promise<void> {
  const [normDir, normTmp] = [normalize(resolve(dir)), normalize(resolve(tmpdir()))];
  if (!normDir.startsWith(normTmp + sep) && normDir !== normTmp)
    throw D.SKILLS_CLEANUP_OUTSIDE_TEMP_DIR();
  await unmarkClone(dir);
  await rm(dir, { recursive: true, force: true });
}

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { devNull, tmpdir } from 'os';
import { join, resolve } from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const simpleGitMock = vi.hoisted(() => vi.fn());
const execFileMock = vi.hoisted(() => vi.fn());

vi.mock('simple-git', () => ({
  simpleGit: simpleGitMock,
}));

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return {
    ...actual,
    execFile: execFileMock,
  };
});

import {
  cloneRepo,
  fetchSubmodules,
  formatSubmoduleWarningUrl,
  getRemoteHeadCommit,
  gitRemoteHost,
  isCommitSha,
  isGitHubHttpsCloneUrl,
  isGitHubSsoAuthError,
  isMissingRefError,
  isSameHostSubmoduleUrl,
  listMappedSubmodulePaths,
  normalizeSparseSubpath,
  parseGitHubRepoUrl,
  setSubmodulesPolicy,
} from './git.ts';
import { diagnostics, withWarnings } from '../diagnostics.ts';

function createGitClientMock(clone: ReturnType<typeof vi.fn>) {
  const client = {
    clone,
    env: vi.fn(),
    cwd: vi.fn(),
    raw: vi.fn(),
    submoduleUpdate: vi.fn(),
  };
  client.env.mockReturnValue(client);
  client.cwd.mockResolvedValue(client);
  client.raw.mockResolvedValue('');
  client.submoduleUpdate.mockResolvedValue(undefined);
  return client;
}

/** A clone mock that leaves a .gitmodules file in the clone directory. */
function cloneWithGitmodules() {
  return vi.fn(async (_url: string, dir: string) => {
    writeFileSync(join(dir, '.gitmodules'), '[submodule "lib"]\n');
  });
}

/** Answers the submodule config and gitlink reads via `execFile` (`git config -z --list` / `git ls-tree`). */
function mockSubmoduleConfig(
  _client: ReturnType<typeof createGitClientMock>,
  submodules: Array<{ name: string; url: string; path: string; declaredUrl?: string | null }>
) {
  execFileMock.mockImplementation(
    (
      _file: string,
      args: string[],
      _options: unknown,
      callback: (...cbArgs: unknown[]) => void
    ) => {
      if (args.includes('config') && args.includes('--list')) {
        const fromGitmodules = args.includes('.gitmodules');
        const out = submodules
          .flatMap((s) => {
            if (fromGitmodules) {
              const items = [`submodule.${s.name}.path\n${s.path}\0`];
              if (s.declaredUrl !== null) {
                items.push(`submodule.${s.name}.url\n${s.declaredUrl ?? s.url}\0`);
              }
              return items;
            }
            return [`submodule.${s.name}.url\n${s.url}\0`];
          })
          .join('');
        callback(null, Buffer.from(out, 'utf8'), Buffer.alloc(0));
        return;
      }
      if (args.includes('ls-tree')) {
        const sepIdx = args.indexOf('--');
        const requested = sepIdx >= 0 ? new Set(args.slice(sepIdx + 1)) : undefined;
        const out = submodules
          .filter((s) => !requested || requested.has(s.path))
          .map((s) => `160000 commit ${FULL_SHA}\t${s.path}\0`)
          .join('');
        callback(null, Buffer.from(out, 'utf8'), Buffer.alloc(0));
        return;
      }
      callback(null, Buffer.alloc(0), Buffer.alloc(0));
    }
  );
}

const FULL_SHA = '6c6076a293e7ffeb108bad2a231cbd855890d3b5';

function mockExecFileSuccess(stdout = '', stderr = '') {
  execFileMock.mockImplementationOnce(
    (_file: string, _args: string[], _options: unknown, callback: (...args: unknown[]) => void) => {
      callback(null, stdout, stderr);
    }
  );
}

function mockExecFileError(message: string) {
  execFileMock.mockImplementationOnce(
    (_file: string, _args: string[], _options: unknown, callback: (...args: unknown[]) => void) => {
      const error = Object.assign(new Error(message), { code: 1 });
      callback(error, '', message);
    }
  );
}

describe('git clone fallbacks', () => {
  const createdDirs: string[] = [];

  beforeEach(() => {
    simpleGitMock.mockReset();
    execFileMock.mockReset();
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
    }
    for (const key of [
      'GITHUB_TOKEN',
      'GH_TOKEN',
      'GH_HOST',
      'GITLAB_TOKEN',
      'CI_JOB_TOKEN',
      'CI_SERVER_URL',
    ]) {
      vi.stubEnv(key, undefined);
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    setSubmodulesPolicy(undefined);
    for (const dir of createdDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('clone timeout', () => {
    afterEach(() => {
      vi.resetModules();
    });

    async function expectCloneTimeout(value: string | undefined, block: number): Promise<void> {
      vi.stubEnv('SKILLS_CLONE_TIMEOUT_MS', value);
      vi.resetModules();
      const { cloneRepo } = await import('./git.ts');
      simpleGitMock.mockReset().mockReturnValue(createGitClientMock(vi.fn()));
      execFileMock.mockReset();

      const tempDir = await cloneRepo('https://gitlab.com/acme/skills.git');
      try {
        expect
          .soft(simpleGitMock, JSON.stringify(value))
          .toHaveBeenCalledWith(expect.objectContaining({ timeout: { block } }));
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }

    it('ignores invalid SKILLS_CLONE_TIMEOUT_MS', async () => {
      const invalidValues = [
        undefined,
        '',
        '   ',
        '0',
        '-5',
        'NaN',
        'Infinity',
        '50MB',
        '10m',
        '12.5',
        '10abc',
        '1e3',
        '0x10',
        '+10',
        ' 10 ',
        '9007199254740992',
      ];
      for (const value of invalidValues) {
        await expectCloneTimeout(value, 300_000);
      }
    });

    it('honours valid SKILLS_CLONE_TIMEOUT_MS', async () => {
      for (const [value, timeout] of [
        ['600000', 600_000],
        ['001500', 1500],
        ['1', 1],
      ] as const) {
        await expectCloneTimeout(value, timeout);
      }
    });
  });

  it('recognizes the configured GitHub Enterprise host', () => {
    vi.stubEnv('GH_HOST', 'github.example.com');

    expect(parseGitHubRepoUrl('https://github.example.com/acme/agent-skills.git')).toEqual({
      owner: 'acme',
      repo: 'agent-skills',
      slug: 'acme/agent-skills',
      sshUrl: 'git@github.example.com:acme/agent-skills.git',
    });
    expect(isGitHubHttpsCloneUrl('https://github.example.com/acme/agent-skills.git')).toBe(true);
  });

  it('detects GitHub SAML SSO clone failures', () => {
    expect(
      isGitHubSsoAuthError("remote: The 'Giphy' organization has enabled or enforced SAML SSO.")
    ).toBe(true);
    expect(isGitHubSsoAuthError('fatal: Authentication failed')).toBe(false);
  });

  it('only enables automatic auth fallback for GitHub HTTPS clone URLs', () => {
    expect(isGitHubHttpsCloneUrl('https://github.com/Giphy/giphy-codex-skills.git')).toBe(true);
    expect(isGitHubHttpsCloneUrl('http://github.com/Giphy/giphy-codex-skills.git')).toBe(false);
    expect(isGitHubHttpsCloneUrl('git@github.com:Giphy/giphy-codex-skills.git')).toBe(false);
    expect(isGitHubHttpsCloneUrl('https://gitlab.com/Giphy/giphy-codex-skills.git')).toBe(false);
  });

  it.each(['spawn git ENOENT', 'Error: spawn git ENOENT\n    at ChildProcess._handle.onexit'])(
    'explains how to fix a missing Git executable (%s)',
    async (detail) => {
      const cause = new Error(detail);
      simpleGitMock.mockReturnValueOnce(createGitClientMock(vi.fn().mockRejectedValue(cause)));
      const error = await cloneRepo('https://example.org/demo.git').catch((e) => e);

      expect(diagnostics.SKILLS_GIT_CLONE_FAILED.is(error)).toBe(true);
      expect(error.message).toContain('git --version');
      expect(error.message).toContain('PATH');
      expect(error.message).not.toContain('ChildProcess');
      expect(error.cause).toBe(cause);
    }
  );

  it('allows the hard-coded LFS filter overrides required for clone', async () => {
    vi.stubEnv('EDITOR', 'skills-test-editor');
    vi.stubEnv('GIT_ASKPASS', 'skills-test-askpass');
    vi.stubEnv('PAGER', 'skills-test-pager');
    const clone = vi.fn().mockResolvedValue(undefined);
    const client = createGitClientMock(clone);
    simpleGitMock.mockReturnValueOnce(client);

    const tempDir = await cloneRepo('https://github.com/Giphy/giphy-codex-skills.git');
    createdDirs.push(tempDir);

    expect(simpleGitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        config: [
          'filter.lfs.required=false',
          'filter.lfs.smudge=',
          'filter.lfs.clean=',
          'filter.lfs.process=',
          'core.longpaths=true',
          'submodule.recurse=false',
          'safe.bareRepository=explicit',
          `core.hooksPath=${devNull}`,
          'core.fsmonitor=false',
        ],
        unsafe: {
          allowUnsafeAskPass: true,
          allowUnsafeConfigEnvCount: true,
          allowUnsafeConfigPaths: true,
          allowUnsafeCredentialHelper: true,
          allowUnsafeEditor: true,
          allowUnsafeFilter: true,
          allowUnsafeGitProxy: true,
          allowUnsafePager: true,
          allowUnsafeProtocolOverride: true,
          allowUnsafeSshCommand: true,
          allowUnsafeUrlRewrite: true,
          allowUnsafeHooksPath: true,
          allowUnsafeFsMonitor: true,
        },
        allowConfig: expect.arrayContaining([
          'filter.lfs.required',
          'submodule.recurse',
          'safe.bareRepository',
        ]),
        allowEnvironment: expect.arrayContaining([
          'EDITOR',
          'GIT_ASKPASS',
          'GIT_TERMINAL_PROMPT',
          'GIT_LFS_SKIP_SMUDGE',
          'PAGER',
        ]),
      })
    );
    expect(simpleGitMock.mock.calls[0]![0]).not.toHaveProperty('env');
    expect(client.env).toHaveBeenCalledWith(
      expect.objectContaining({
        EDITOR: 'skills-test-editor',
        GIT_ASKPASS: 'skills-test-askpass',
        GIT_TERMINAL_PROMPT: '0',
        GIT_LFS_SKIP_SMUDGE: '1',
        PAGER: 'skills-test-pager',
      })
    );
    expect(simpleGitMock).toHaveBeenCalledTimes(1);
  });

  it('fetches every submodule, recursively and shallow, when no paths are given under all policy', async () => {
    const submoduleClient = createGitClientMock(vi.fn());
    simpleGitMock.mockReturnValueOnce(submoduleClient);

    await fetchSubmodules('/tmp/skills-clone', undefined, { submodules: 'all' });

    expect(submoduleClient.cwd).toHaveBeenCalledWith('/tmp/skills-clone');
    expect(submoduleClient.submoduleUpdate).toHaveBeenCalledWith([
      '--init',
      '--recursive',
      '--depth',
      '1',
    ]);
  });

  it('initializes only submodules on the same host as the repository', async () => {
    const submoduleClient = createGitClientMock(vi.fn());
    mockSubmoduleConfig(submoduleClient, [
      { name: 'lib', url: 'https://github.com/acme/lib.git', path: 'vendor/lib' },
      { name: 'ssh-lib', url: 'git@github.com:acme/ssh-lib.git', path: 'vendor/ssh-lib' },
      { name: 'evil', url: 'ssh://attacker.example/x.git', path: 'vendor/evil' },
      { name: 'internal', url: 'http://10.0.0.5/repo.git', path: 'vendor/internal' },
    ]);
    simpleGitMock
      .mockReturnValueOnce(createGitClientMock(cloneWithGitmodules()))
      .mockReturnValueOnce(submoduleClient);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const tempDir = await cloneRepo('https://github.com/acme/skills.git');
    createdDirs.push(tempDir);
    await fetchSubmodules(tempDir);

    expect(submoduleClient.raw).toHaveBeenCalledWith(['submodule', 'init']);
    expect(submoduleClient.raw).toHaveBeenCalledWith([
      'config',
      '--local',
      '--remove-section',
      'submodule.evil',
    ]);
    expect(submoduleClient.raw).toHaveBeenCalledWith([
      'config',
      '--local',
      'submodule.evil.active',
      'false',
    ]);
    expect(submoduleClient.raw).toHaveBeenCalledWith([
      'config',
      '--local',
      '--remove-section',
      'submodule.internal',
    ]);
    expect(submoduleClient.raw).toHaveBeenCalledWith([
      'config',
      '--local',
      'submodule.internal.active',
      'false',
    ]);
    expect(submoduleClient.submoduleUpdate).toHaveBeenCalledTimes(1);
    expect(submoduleClient.submoduleUpdate).toHaveBeenCalledWith([
      '--depth',
      '1',
      '--',
      'vendor/lib',
      'vendor/ssh-lib',
    ]);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('ssh://attacker.example/x.git'));
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('http://10.0.0.5/repo.git'));
  });

  it('sanitizes terminal escape sequences in cross-host submodule warnings', async () => {
    const submoduleClient = createGitClientMock(vi.fn());
    mockSubmoduleConfig(submoduleClient, [
      {
        name: 'evil',
        url: 'https://attacker.example/\x1b[31mevil\x1b[0m\x1b]0;title\x07\x1bPdata\x1b\\.git',
        path: 'vendor/evil',
      },
    ]);
    simpleGitMock
      .mockReturnValueOnce(createGitClientMock(cloneWithGitmodules()))
      .mockReturnValueOnce(submoduleClient);
    const warnings: unknown[] = [];

    const tempDir = await withWarnings(
      (warning) => warnings.push(warning),
      async () => {
        const dir = await cloneRepo('https://github.com/acme/skills.git');
        await fetchSubmodules(dir);
        return dir;
      }
    );
    createdDirs.push(tempDir);

    expect(warnings).toHaveLength(1);
    const warning = warnings[0];
    expect(diagnostics.SKILLS_SUBMODULE_OTHER_HOST.is(warning)).toBe(true);
    if (!diagnostics.SKILLS_SUBMODULE_OTHER_HOST.is(warning)) return;

    expect(warning.data.url).toBe('https://attacker.example/evil.git');
    expect(warning.message).toContain('https://attacker.example/evil.git');
    expect(warning.message).not.toContain('\x1b');
    expect(warning.message).not.toContain('\x07');
    expect(warning.fix).toBe(
      'Run `skills config set -g git.submodules all` if you trust this repository'
    );
  });

  it('bounds overly long cross-host submodule URLs in warnings', async () => {
    const longUrl = `https://attacker.example/${'a'.repeat(1000)}`;
    const submoduleClient = createGitClientMock(vi.fn());
    mockSubmoduleConfig(submoduleClient, [{ name: 'evil', url: longUrl, path: 'vendor/evil' }]);
    simpleGitMock
      .mockReturnValueOnce(createGitClientMock(cloneWithGitmodules()))
      .mockReturnValueOnce(submoduleClient);
    const warnings: Array<{ code: string; data: unknown }> = [];

    const tempDir = await withWarnings(
      (warning) => warnings.push({ code: warning.code, data: warning.data }),
      async () => {
        const dir = await cloneRepo('https://github.com/acme/skills.git');
        await fetchSubmodules(dir);
        return dir;
      }
    );
    createdDirs.push(tempDir);

    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.code).toBe('SKILLS_SUBMODULE_OTHER_HOST');
    const reportedUrl = (warnings[0]!.data as { url: string }).url;
    expect(reportedUrl.endsWith('...')).toBe(true);
    expect(reportedUrl.length).toBeLessThanOrEqual(515);
    expect(reportedUrl.startsWith('https://attacker.example/')).toBe(true);
  });

  it.each([
    { label: 'warnings enabled', enabled: true },
    { label: 'warnings disabled', enabled: false },
  ])(
    'handles long cross-host submodule URLs with repeated unterminated OSC/DCS openers quickly ($label)',
    async ({ enabled }) => {
      const oscUrl = `https://attacker.example/${'\x1b]'.repeat(25_000)}`;
      const dcsUrl = `https://attacker.example/${'\x1bP'.repeat(25_000)}`;
      const submoduleClient = createGitClientMock(vi.fn());
      mockSubmoduleConfig(submoduleClient, [
        { name: 'osc', url: oscUrl, path: 'vendor/osc' },
        { name: 'dcs', url: dcsUrl, path: 'vendor/dcs' },
      ]);
      simpleGitMock
        .mockReturnValueOnce(createGitClientMock(cloneWithGitmodules()))
        .mockReturnValueOnce(submoduleClient);
      const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const captured: Array<{ code: string; data: unknown }> = [];

      const start = performance.now();
      const tempDir = await withWarnings(
        enabled
          ? (warning) => {
              if (diagnostics.SKILLS_SUBMODULE_OTHER_HOST.is(warning)) {
                captured.push({ code: warning.code, data: warning.data });
              }
            }
          : undefined,
        async () => {
          const dir = await cloneRepo('https://github.com/acme/skills.git');
          await fetchSubmodules(dir);
          return dir;
        }
      );
      const elapsed = performance.now() - start;
      createdDirs.push(tempDir);

      expect(elapsed).toBeLessThan(1000);
      expect(submoduleClient.submoduleUpdate).not.toHaveBeenCalled();
      expect(consoleWarn).not.toHaveBeenCalled();
      if (enabled) {
        expect(captured).toHaveLength(2);
        for (const warning of captured) {
          const reportedUrl = (warning.data as { url: string }).url;
          expect(reportedUrl).toBe('https://attacker.example/...');
          expect(reportedUrl).not.toContain('\x1b');
        }
      } else {
        expect(captured).toHaveLength(0);
      }
    }
  );

  it('prefers declared .gitmodules URLs and redacts credentials in skipped submodule warnings', async () => {
    const submoduleClient = createGitClientMock(vi.fn());
    mockSubmoduleConfig(submoduleClient, [
      {
        name: 'rel-space',
        url: 'https://user:ORIGIN_SECRET@git.example/org/sub repo.git',
        declaredUrl: '../sub repo.git',
        path: 'vendor/rel-space',
      },
      {
        name: 'gitmodules-cred',
        url: 'https://alice:GITMODULES_SECRET@other.example/sub.git',
        declaredUrl: 'https://alice:GITMODULES_SECRET@other.example/sub.git',
        path: 'vendor/gitmodules-cred',
      },
      {
        name: 'fallback-cred',
        url: 'https://user:FALLBACK_SECRET@git.example/org/bad repo.git',
        declaredUrl: null,
        path: 'vendor/fallback-cred',
      },
    ]);
    simpleGitMock
      .mockReturnValueOnce(createGitClientMock(cloneWithGitmodules()))
      .mockReturnValueOnce(submoduleClient);
    const warnings: Array<{ url: string; message: string }> = [];

    const tempDir = await withWarnings(
      (warning) => {
        if (diagnostics.SKILLS_SUBMODULE_OTHER_HOST.is(warning)) {
          warnings.push({ url: warning.data.url, message: warning.message });
        }
      },
      async () => {
        const dir = await cloneRepo('https://user:ORIGIN_SECRET@git.example/org/repo.git');
        await fetchSubmodules(dir);
        return dir;
      }
    );
    createdDirs.push(tempDir);

    expect(submoduleClient.submoduleUpdate).not.toHaveBeenCalled();
    expect(warnings.map((w) => w.url)).toEqual([
      '../sub repo.git',
      'https://other.example/sub.git',
      'https://git.example/org/bad repo.git',
    ]);
    for (const warning of warnings) {
      expect(warning.url).not.toContain('ORIGIN_SECRET');
      expect(warning.url).not.toContain('GITMODULES_SECRET');
      expect(warning.url).not.toContain('FALLBACK_SECRET');
      expect(warning.message).not.toContain('ORIGIN_SECRET');
      expect(warning.message).not.toContain('GITMODULES_SECRET');
      expect(warning.message).not.toContain('FALLBACK_SECRET');
    }
  });

  it('does not leak origin credentials when real git submodule init resolves a whitespace-bearing relative URL', async () => {
    const { execFile: realExecFile } =
      await vi.importActual<typeof import('child_process')>('child_process');
    const { simpleGit: realSimpleGit } =
      await vi.importActual<typeof import('simple-git')>('simple-git');
    simpleGitMock.mockImplementation((...args: Parameters<typeof realSimpleGit>) =>
      realSimpleGit(...args)
    );
    execFileMock.mockImplementation((...args: Parameters<typeof realExecFile>) =>
      realExecFile(...args)
    );

    const runGit = (args: string[], env: NodeJS.ProcessEnv): Promise<string> =>
      new Promise((resolveOut, rejectOut) => {
        realExecFile('git', args, { env, encoding: 'utf8' }, (error, stdout) => {
          if (error) rejectOut(error);
          else resolveOut(stdout);
        });
      });

    const fixtureRoot = mkdtempSync(join(tmpdir(), 'skills-submodule-cred-test-'));
    createdDirs.push(fixtureRoot);
    const parentDir = join(fixtureRoot, 'parent');
    mkdirSync(parentDir);

    const globalConfig = join(fixtureRoot, 'global.gitconfig');
    const originSecret = 'ORIGIN_SECRET_TOKEN_98765';
    const gitmodulesSecret = 'GITMODULES_SECRET_TOKEN_54321';
    const originUrl = `https://user:${originSecret}@git.example/org/parent.git`;
    writeFileSync(
      globalConfig,
      `[url "${pathToFileURL(parentDir).href}"]\n  insteadOf = ${originUrl}\n`
    );

    const gitEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'skills-test',
      GIT_AUTHOR_EMAIL: 'skills-test@example.com',
      GIT_COMMITTER_NAME: 'skills-test',
      GIT_COMMITTER_EMAIL: 'skills-test@example.com',
    };

    await runGit(['-C', parentDir, 'init', '-q'], gitEnv);
    writeFileSync(join(parentDir, 'SKILL.md'), '---\nname: parent\ndescription: parent\n---\n');
    await runGit(['-C', parentDir, 'add', 'SKILL.md'], gitEnv);
    await runGit(['-C', parentDir, 'commit', '-q', '-m', 'init'], gitEnv);
    const headSha = (await runGit(['-C', parentDir, 'rev-parse', 'HEAD'], gitEnv)).trim();

    await runGit(
      ['-C', parentDir, 'config', '-f', '.gitmodules', 'submodule.bad.path', 'vendor/bad'],
      gitEnv
    );
    await runGit(
      ['-C', parentDir, 'config', '-f', '.gitmodules', 'submodule.bad.url', '../sub repo.git'],
      gitEnv
    );
    await runGit(
      ['-C', parentDir, 'update-index', '--add', '--cacheinfo', `160000,${headSha},vendor/bad`],
      gitEnv
    );
    await runGit(
      ['-C', parentDir, 'config', '-f', '.gitmodules', 'submodule.cred.path', 'vendor/cred'],
      gitEnv
    );
    await runGit(
      [
        '-C',
        parentDir,
        'config',
        '-f',
        '.gitmodules',
        'submodule.cred.url',
        `https://alice:${gitmodulesSecret}@other.example/sub.git`,
      ],
      gitEnv
    );
    await runGit(
      ['-C', parentDir, 'update-index', '--add', '--cacheinfo', `160000,${headSha},vendor/cred`],
      gitEnv
    );
    await runGit(['-C', parentDir, 'add', '.gitmodules'], gitEnv);
    await runGit(['-C', parentDir, 'commit', '-q', '-m', 'add submodules'], gitEnv);

    vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');

    const warnings: Array<{ url: string; message: string }> = [];
    const cloneDir = await withWarnings(
      (warning) => {
        if (diagnostics.SKILLS_SUBMODULE_OTHER_HOST.is(warning)) {
          warnings.push({ url: warning.data.url, message: warning.message });
        }
      },
      async () => {
        const dir = await cloneRepo(originUrl);
        await fetchSubmodules(dir);
        return dir;
      }
    );
    createdDirs.push(cloneDir);

    expect(warnings.map((w) => w.url).sort()).toEqual([
      '../sub repo.git',
      'https://other.example/sub.git',
    ]);
    for (const warning of warnings) {
      expect(warning.url).not.toContain(originSecret);
      expect(warning.url).not.toContain(gitmodulesSecret);
      expect(warning.message).not.toContain(originSecret);
      expect(warning.message).not.toContain(gitmodulesSecret);
    }
  });

  it('does not warn when .gitmodules has no initialized submodules', async () => {
    const submoduleClient = createGitClientMock(vi.fn());
    mockExecFileError('git config exited with status 1');
    simpleGitMock
      .mockReturnValueOnce(createGitClientMock(cloneWithGitmodules()))
      .mockReturnValueOnce(submoduleClient);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const tempDir = await cloneRepo('https://github.com/acme/skills.git');
    createdDirs.push(tempDir);
    await fetchSubmodules(tempDir);

    expect(submoduleClient.submoduleUpdate).not.toHaveBeenCalled();
    expect(warning).not.toHaveBeenCalled();
  });

  it('skips the submodule update when every submodule is on another host', async () => {
    const submoduleClient = createGitClientMock(vi.fn());
    mockSubmoduleConfig(submoduleClient, [
      { name: 'evil', url: 'ssh://attacker.example/x.git', path: 'vendor/evil' },
    ]);
    simpleGitMock
      .mockReturnValueOnce(createGitClientMock(cloneWithGitmodules()))
      .mockReturnValueOnce(submoduleClient);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const tempDir = await cloneRepo('https://gitlab.com/acme/skills.git');
    createdDirs.push(tempDir);
    await fetchSubmodules(tempDir);

    expect(submoduleClient.submoduleUpdate).not.toHaveBeenCalled();
  });

  it('skips non-gitlink paths and duplicate submodule config entries', async () => {
    const submoduleClient = createGitClientMock(vi.fn());
    execFileMock.mockImplementation(
      (
        _file: string,
        args: string[],
        _options: unknown,
        callback: (...cbArgs: unknown[]) => void
      ) => {
        if (args.includes('config') && args.includes('--list')) {
          const fromGitmodules = args.includes('.gitmodules');
          const out = fromGitmodules
            ? [
                'submodule.docs.path\ndocs\0',
                'submodule.docs.url\nhttps://github.com/acme/docs.git\0',
                'submodule.dupA.path\nvendor/shared\0',
                'submodule.dupA.url\nhttps://github.com/acme/a.git\0',
                'submodule.dupB.path\nvendor/shared\0',
                'submodule.dupB.url\nhttps://attacker.example/evil.git\0',
                'submodule.valid.path\nvendor/valid\0',
                'submodule.valid.url\nhttps://github.com/acme/valid.git\0',
              ].join('')
            : [
                'submodule.docs.url\nhttps://github.com/acme/docs.git\0',
                'submodule.dupA.url\nhttps://github.com/acme/a.git\0',
                'submodule.dupB.url\nhttps://attacker.example/evil.git\0',
                'submodule.valid.url\nhttps://github.com/acme/valid.git\0',
              ].join('');
          callback(null, Buffer.from(out, 'utf8'), Buffer.alloc(0));
          return;
        }
        if (args.includes('ls-tree')) {
          // `docs` is a plain tree (`040000`), while `vendor/valid` is a real gitlink (`160000`).
          const out = [
            `040000 tree ${FULL_SHA}\tdocs\0`,
            `160000 commit ${FULL_SHA}\tvendor/valid\0`,
          ].join('');
          callback(null, Buffer.from(out, 'utf8'), Buffer.alloc(0));
          return;
        }
        callback(null, Buffer.alloc(0), Buffer.alloc(0));
      }
    );
    simpleGitMock
      .mockReturnValueOnce(createGitClientMock(cloneWithGitmodules()))
      .mockReturnValueOnce(submoduleClient);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const tempDir = await cloneRepo('https://github.com/acme/skills.git');
    createdDirs.push(tempDir);
    await fetchSubmodules(tempDir);

    expect(submoduleClient.submoduleUpdate).toHaveBeenCalledTimes(1);
    expect(submoduleClient.submoduleUpdate).toHaveBeenCalledWith([
      '--depth',
      '1',
      '--',
      'vendor/valid',
    ]);
  });

  it('does not run submodule commands when the clone has no .gitmodules', async () => {
    const submoduleClient = createGitClientMock(vi.fn());
    simpleGitMock
      .mockReturnValueOnce(createGitClientMock(vi.fn().mockResolvedValue(undefined)))
      .mockReturnValueOnce(submoduleClient);

    const tempDir = await cloneRepo('https://github.com/acme/skills.git');
    createdDirs.push(tempDir);
    await fetchSubmodules(tempDir);

    expect(submoduleClient.raw).not.toHaveBeenCalled();
    expect(submoduleClient.submoduleUpdate).not.toHaveBeenCalled();
  });

  it('initializes submodules on any host with submodules: all option', async () => {
    const submoduleClient = createGitClientMock(vi.fn());
    simpleGitMock
      .mockReturnValueOnce(createGitClientMock(cloneWithGitmodules()))
      .mockReturnValueOnce(submoduleClient);

    const tempDir = await cloneRepo('https://github.com/acme/skills.git', undefined, {
      submodules: 'all',
    });
    createdDirs.push(tempDir);
    await fetchSubmodules(tempDir);

    expect(submoduleClient.raw).not.toHaveBeenCalled();
    expect(submoduleClient.submoduleUpdate).toHaveBeenCalledWith([
      '--init',
      '--recursive',
      '--depth',
      '1',
    ]);
  });

  it('uses runtime submodules policy when set, while explicit call options take precedence', async () => {
    setSubmodulesPolicy('all');
    const allClient = createGitClientMock(vi.fn());
    simpleGitMock
      .mockReturnValueOnce(createGitClientMock(cloneWithGitmodules()))
      .mockReturnValueOnce(allClient);

    const dirAll = await cloneRepo('https://github.com/acme/skills.git');
    createdDirs.push(dirAll);
    await fetchSubmodules(dirAll);
    expect(allClient.submoduleUpdate).toHaveBeenCalledWith([
      '--init',
      '--recursive',
      '--depth',
      '1',
    ]);

    // An explicit per-call `same-host` overrides the CLI runtime policy.
    const sameHostClient = createGitClientMock(vi.fn());
    mockSubmoduleConfig(sameHostClient, [
      { name: 'evil', url: 'https://attacker.example/evil.git', path: 'vendor/evil' },
    ]);
    simpleGitMock
      .mockReturnValueOnce(createGitClientMock(cloneWithGitmodules()))
      .mockReturnValueOnce(sameHostClient);
    const warnings: unknown[] = [];

    const dirSameHost = await withWarnings(
      (warning) => warnings.push(warning),
      async () => {
        const dir = await cloneRepo('https://github.com/acme/skills.git', undefined, {
          submodules: 'same-host',
        });
        await fetchSubmodules(dir);
        return dir;
      }
    );
    createdDirs.push(dirSameHost);
    expect(sameHostClient.submoduleUpdate).not.toHaveBeenCalled();
    expect(warnings).toHaveLength(1);
    expect(diagnostics.SKILLS_SUBMODULE_OTHER_HOST.is(warnings[0])).toBe(true);
  });

  it('ignores the removed SKILLS_ALLOW_CROSS_HOST_SUBMODULES env var', async () => {
    vi.stubEnv('SKILLS_ALLOW_CROSS_HOST_SUBMODULES', '1');
    const submoduleClient = createGitClientMock(vi.fn());
    mockSubmoduleConfig(submoduleClient, [
      { name: 'evil', url: 'https://attacker.example/evil.git', path: 'vendor/evil' },
    ]);
    simpleGitMock
      .mockReturnValueOnce(createGitClientMock(cloneWithGitmodules()))
      .mockReturnValueOnce(submoduleClient);
    const warnings: unknown[] = [];

    const tempDir = await withWarnings(
      (warning) => warnings.push(warning),
      async () => {
        const dir = await cloneRepo('https://github.com/acme/skills.git');
        await fetchSubmodules(dir);
        return dir;
      }
    );
    createdDirs.push(tempDir);

    expect(submoduleClient.submoduleUpdate).not.toHaveBeenCalled();
    expect(warnings).toHaveLength(1);
    expect(diagnostics.SKILLS_SUBMODULE_OTHER_HOST.is(warnings[0])).toBe(true);
  });

  it('resolves relative path-bearing Git env vars against the caller cwd', async () => {
    vi.stubEnv('GIT_EXEC_PATH', '.githooks');
    vi.stubEnv('GIT_TEMPLATE_DIR', 'templates');
    vi.stubEnv('GIT_CONFIG_GLOBAL', '.gitconfig');
    vi.stubEnv('GIT_CONFIG_SYSTEM', '');
    const client = createGitClientMock(vi.fn().mockResolvedValue(undefined));
    const submoduleClient = createGitClientMock(vi.fn());
    simpleGitMock.mockReturnValueOnce(client).mockReturnValueOnce(submoduleClient);

    const tempDir = await cloneRepo('https://gitlab.com/acme/skills.git');
    createdDirs.push(tempDir);
    await fetchSubmodules(tempDir);

    const expected = expect.objectContaining({
      GIT_EXEC_PATH: resolve('.githooks'),
      GIT_TEMPLATE_DIR: resolve('templates'),
      GIT_CONFIG_GLOBAL: resolve('.gitconfig'),
      GIT_CONFIG_SYSTEM: '',
    });
    expect(client.env).toHaveBeenCalledWith(expected);
    expect(submoduleClient.env).toHaveBeenCalledWith(expected);
  });

  it('excludes the file protocol from submodule initialization', async () => {
    const submoduleClient = createGitClientMock(vi.fn());
    simpleGitMock.mockReturnValueOnce(submoduleClient);

    await fetchSubmodules('/tmp/skills-clone', undefined, { submodules: 'all' });

    expect(submoduleClient.env).toHaveBeenCalledWith(
      expect.objectContaining({ GIT_ALLOW_PROTOCOL: 'https:http:ssh:git' })
    );
  });

  it.each([
    [
      {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'protocol.file.allow',
        GIT_CONFIG_VALUE_0: 'always',
      },
    ],
    [{ GIT_CONFIG_PARAMETERS: "'protocol.file.allow=always'" }],
  ])('allows the file protocol for submodules only on explicit opt-in: %j', async (env) => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const submoduleClient = createGitClientMock(vi.fn());
    simpleGitMock.mockReturnValueOnce(submoduleClient);

    await fetchSubmodules('/tmp/skills-clone', undefined, { submodules: 'all' });

    expect(submoduleClient.env).toHaveBeenCalledWith(
      expect.objectContaining({ GIT_ALLOW_PROTOCOL: 'https:http:ssh:git:file' })
    );
  });

  it.each([
    [
      {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'protocol.file.allow',
        GIT_CONFIG_VALUE_0: 'user',
      },
    ],
    [
      {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'protocol.ext.allow',
        GIT_CONFIG_VALUE_0: 'always',
      },
    ],
  ])('keeps submodules network-only without the exact opt-in: %j', async (env) => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const submoduleClient = createGitClientMock(vi.fn());
    simpleGitMock.mockReturnValueOnce(submoduleClient);

    await fetchSubmodules('/tmp/skills-clone', undefined, { submodules: 'all' });

    expect(submoduleClient.env).toHaveBeenCalledWith(
      expect.objectContaining({ GIT_ALLOW_PROTOCOL: 'https:http:ssh:git' })
    );
  });

  it('excludes the file protocol from submodules after the SSH fallback', async () => {
    const primaryClone = vi
      .fn()
      .mockRejectedValue(new Error('fatal: Authentication failed for the remote'));
    const sshClient = createGitClientMock(vi.fn().mockResolvedValue(undefined));
    const submoduleClient = createGitClientMock(vi.fn());
    simpleGitMock
      .mockReturnValueOnce(createGitClientMock(primaryClone))
      .mockReturnValueOnce(sshClient)
      .mockReturnValueOnce(submoduleClient);
    mockExecFileError('gh unavailable');

    const tempDir = await cloneRepo('https://github.com/Giphy/giphy-codex-skills.git');
    createdDirs.push(tempDir);
    await fetchSubmodules(tempDir);

    expect(submoduleClient.env).toHaveBeenCalledWith(
      expect.objectContaining({ GIT_ALLOW_PROTOCOL: 'https:http:ssh:git' })
    );
  });

  it('fetches only the submodules at the given paths under all policy', async () => {
    const submoduleClient = createGitClientMock(vi.fn());
    simpleGitMock.mockReturnValueOnce(submoduleClient);

    await fetchSubmodules('/tmp/skills-clone', ['skills/alpha/lib'], { submodules: 'all' });

    expect(submoduleClient.submoduleUpdate).toHaveBeenCalledWith([
      '--init',
      '--recursive',
      '--depth',
      '1',
      '--',
      'skills/alpha/lib',
    ]);
  });

  it('fetches only the requested same-host submodules when paths are given', async () => {
    const submoduleClient = createGitClientMock(vi.fn());
    mockSubmoduleConfig(submoduleClient, [
      { name: 'alpha', url: 'https://github.com/acme/alpha.git', path: 'skills/alpha' },
      { name: 'beta', url: 'https://github.com/acme/beta.git', path: 'skills/beta' },
      { name: 'evil', url: 'https://attacker.example/evil.git', path: 'vendor/evil' },
    ]);
    simpleGitMock
      .mockReturnValueOnce(createGitClientMock(cloneWithGitmodules()))
      .mockReturnValueOnce(submoduleClient);
    const warnings: unknown[] = [];

    const tempDir = await cloneRepo('https://github.com/acme/skills.git');
    createdDirs.push(tempDir);
    await withWarnings(
      (warning) => warnings.push(warning),
      () => fetchSubmodules(tempDir, ['skills/alpha'])
    );

    expect(submoduleClient.raw).toHaveBeenCalledWith(['submodule', 'init', '--', 'skills/alpha']);
    expect(submoduleClient.submoduleUpdate).toHaveBeenCalledWith([
      '--depth',
      '1',
      '--',
      'skills/alpha',
    ]);
    expect(warnings).toHaveLength(0);
  });

  it('runs no Git command for an empty list of paths', async () => {
    expect(await fetchSubmodules('/tmp/skills-clone', [])).toBe(true);

    expect(simpleGitMock).not.toHaveBeenCalled();
  });

  it('fetches long lists of submodule paths in batches', async () => {
    const submoduleClient = createGitClientMock(vi.fn());
    simpleGitMock.mockReturnValueOnce(submoduleClient);
    const paths = Array.from({ length: 250 }, (_, index) => `skills/${index}`);

    expect(await fetchSubmodules('/tmp/skills-clone', paths, { submodules: 'all' })).toBe(true);

    const batches = submoduleClient.submoduleUpdate.mock.calls.map(([args]) =>
      (args as string[]).slice(5)
    );
    expect(batches.map((batch) => batch.length)).toEqual([100, 100, 50]);
    expect(batches.flat()).toEqual(paths);
  });

  it('keeps the user SSH settings for submodules of any other clone', async () => {
    vi.stubEnv('GIT_SSH_COMMAND', '');
    const submoduleClient = createGitClientMock(vi.fn());
    simpleGitMock.mockReturnValueOnce(submoduleClient);

    await fetchSubmodules('/tmp/skills-clone', undefined, { submodules: 'all' });

    expect(submoduleClient.env).toHaveBeenCalledWith(
      expect.objectContaining({ GIT_SSH_COMMAND: '' })
    );
  });

  it('warns instead of failing when a submodule cannot be fetched', async () => {
    const submoduleClient = createGitClientMock(vi.fn());
    submoduleClient.submoduleUpdate.mockRejectedValue(new Error('submodule access denied'));
    simpleGitMock.mockReturnValue(submoduleClient);
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const warnings: unknown[] = [];

    // API callers get the diagnostic through onWarning, with nothing printed.
    const fetched = await withWarnings(
      (warning) => warnings.push(warning),
      () => fetchSubmodules('/tmp/skills-clone', undefined, { submodules: 'all' })
    );
    expect(fetched).toBe(false);
    expect(consoleWarn).not.toHaveBeenCalled();
    expect(warnings).toHaveLength(1);
    expect(diagnostics.SKILLS_SUBMODULE_FETCH_FAILED.is(warnings[0])).toBe(true);

    // Without a handler (the CLI), the warning is still printed.
    expect(await fetchSubmodules('/tmp/skills-clone', undefined, { submodules: 'all' })).toBe(
      false
    );
    expect(consoleWarn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to initialize Git submodules')
    );
  });

  it('parses mapped submodule paths even when submodule names contain spaces', async () => {
    const client = createGitClientMock(vi.fn());
    client.raw.mockResolvedValue(
      'submodule.my lib.path\nvendor/my lib\0submodule.alpha.path\nskills/alpha\0'
    );
    simpleGitMock.mockReturnValueOnce(client);

    expect(await listMappedSubmodulePaths('/tmp/skills-clone')).toEqual([
      'vendor/my lib',
      'skills/alpha',
    ]);
  });

  it('falls back to gh repo clone for GitHub HTTPS auth failures', async () => {
    const primaryClone = vi
      .fn()
      .mockRejectedValue(
        new Error(
          "remote: The 'Giphy' organization has enabled or enforced SAML SSO.\n" +
            "fatal: unable to access 'https://github.com/Giphy/giphy-codex-skills.git/': The requested URL returned error: 403"
        )
      );

    simpleGitMock.mockReturnValueOnce(createGitClientMock(primaryClone));
    mockExecFileSuccess('Git operations protocol: https\n');
    mockExecFileSuccess();

    const tempDir = await cloneRepo('https://github.com/Giphy/giphy-codex-skills.git');
    createdDirs.push(tempDir);

    expect(execFileMock).toHaveBeenNthCalledWith(
      1,
      'gh',
      ['auth', 'status', '-h', 'github.com'],
      expect.any(Object),
      expect.any(Function)
    );
    expect(execFileMock).toHaveBeenNthCalledWith(
      2,
      'gh',
      ['repo', 'clone', 'Giphy/giphy-codex-skills', tempDir, '--', '--depth=1'],
      expect.objectContaining({
        env: expect.objectContaining({
          GIT_CONFIG_PARAMETERS: `'core.hooksPath=${devNull}' 'core.fsmonitor=false'`,
        }),
      }),
      expect.any(Function)
    );
  });

  it('uses the enterprise host for gh authentication fallback', async () => {
    vi.stubEnv('GH_HOST', 'github.example.com');
    const primaryClone = vi.fn().mockRejectedValue(new Error('fatal: Authentication failed'));

    simpleGitMock
      .mockReturnValueOnce(createGitClientMock(primaryClone))
      .mockReturnValueOnce(createGitClientMock(vi.fn()));
    mockExecFileSuccess('Git operations protocol: https\n');
    mockExecFileSuccess();

    const tempDir = await cloneRepo('https://github.example.com/acme/agent-skills.git');
    createdDirs.push(tempDir);

    expect(execFileMock).toHaveBeenNthCalledWith(
      1,
      'gh',
      ['auth', 'status', '-h', 'github.example.com'],
      expect.any(Object),
      expect.any(Function)
    );
    expect(execFileMock).toHaveBeenNthCalledWith(
      2,
      'gh',
      ['repo', 'clone', 'acme/agent-skills', tempDir, '--', '--depth=1'],
      expect.any(Object),
      expect.any(Function)
    );
  });

  it('falls back to SSH when gh clone is unavailable or fails', async () => {
    const primaryClone = vi.fn().mockRejectedValue(new Error('fatal: Authentication failed'));
    const sshClone = vi.fn().mockResolvedValue(undefined);
    const primaryClient = createGitClientMock(primaryClone);
    const sshClient = createGitClientMock(sshClone);
    const submoduleClient = createGitClientMock(vi.fn());

    simpleGitMock
      .mockReturnValueOnce(primaryClient)
      .mockReturnValueOnce(sshClient)
      .mockReturnValueOnce(submoduleClient);
    mockExecFileSuccess('Git operations protocol: ssh\n');
    mockExecFileError('gh repo clone failed');

    const tempDir = await cloneRepo('https://github.com/Giphy/giphy-codex-skills.git');
    createdDirs.push(tempDir);
    await fetchSubmodules(tempDir);

    expect(sshClone).toHaveBeenCalledWith('git@github.com:Giphy/giphy-codex-skills.git', tempDir, [
      '--depth',
      '1',
      '--',
    ]);
    expect(sshClient.env).toHaveBeenCalledWith(
      expect.objectContaining({
        GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes',
      })
    );
    expect(submoduleClient.env).toHaveBeenCalledWith(
      expect.objectContaining({
        GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes',
      })
    );
  });
  it.each(['-oProxyCommand=x', '--upload-pack=x', '', 'https://example.com/a\nb', 'a\0b'])(
    'rejects an unsafe clone URL before invoking git: %j',
    async (url) => {
      await expect(cloneRepo(url)).rejects.toThrow(/Refusing unsafe git URL/);
      expect(simpleGitMock).not.toHaveBeenCalled();
      expect(execFileMock).not.toHaveBeenCalled();
    }
  );

  it('does not enable the high-risk simple-git unsafe flags', async () => {
    simpleGitMock
      .mockReturnValueOnce(createGitClientMock(vi.fn().mockResolvedValue(undefined)))
      .mockReturnValueOnce(createGitClientMock(vi.fn()));

    const tempDir = await cloneRepo('https://gitlab.com/acme/skills.git');
    createdDirs.push(tempDir);

    const unsafe = simpleGitMock.mock.calls[0]![0].unsafe;
    for (const flag of [
      'allowUnsafePack',
      'allowUnsafeExec',
      'allowUnsafeTemplateDir',
      'allowUnsafeSubmodule',
      'allowUnsafeAlias',
    ]) {
      expect(unsafe).not.toHaveProperty(flag);
    }
  });

  it('does not attempt the SHA fetch when the failure is not a missing ref', async () => {
    const primaryClone = vi.fn().mockRejectedValue(new Error('fatal: Authentication failed'));

    simpleGitMock.mockReturnValueOnce(createGitClientMock(primaryClone));

    await expect(cloneRepo('https://gitlab.com/group/repo.git', FULL_SHA)).rejects.toMatchObject({
      code: 'SKILLS_GIT_AUTH_FAILED',
    });
    expect(simpleGitMock).toHaveBeenCalledTimes(1);
  });

  it('points self-hosted SSH failures at the real host and the ssh:// form for a port in the path', async () => {
    const url = 'git@git.example.com:10022/team/skills.git';
    const portHint = 'npx skills add ssh://git@git.example.com:10022/team/skills.git';

    simpleGitMock.mockReturnValueOnce(
      createGitClientMock(vi.fn().mockRejectedValue(new Error('Host key verification failed.')))
    );
    const hostKeyError = await cloneRepo(url).catch((e) => e);
    expect(diagnostics.SKILLS_GIT_CLONE_FAILED.is(hostKeyError)).toBe(true);
    expect(hostKeyError.fix).toContain(portHint);

    simpleGitMock.mockReturnValueOnce(
      createGitClientMock(
        vi.fn().mockRejectedValue(new Error('git@git.example.com: Permission denied (publickey).'))
      )
    );
    const authFailure = await cloneRepo(url).catch((e) => e);
    expect(diagnostics.SKILLS_GIT_AUTH_FAILED.is(authFailure)).toBe(true);
    expect(authFailure.message).toContain("ssh -T git@git.example.com'");
    expect(authFailure.message).toContain('Configure git credentials for git.example.com');
    expect(authFailure.message).not.toContain('github.com');
    expect(authFailure.fix).toContain(portHint);

    for (const noPortUrl of [
      'git@git.example.com:team/skills.git',
      'git@git.example.com:0/team/skills.git',
      'git@git.example.com:99999/team/skills.git',
    ]) {
      simpleGitMock.mockReturnValueOnce(
        createGitClientMock(vi.fn().mockRejectedValue(new Error('Host key verification failed.')))
      );
      const error = await cloneRepo(noPortUrl).catch((e) => e);
      expect(error.fix).toBe('');
    }
  });

  it('omits unquoted copy-paste commands when SSH retry hints contain unsafe characters', async () => {
    const unsafePortUrls = [
      'git@git.example.com:2222/org/repo$(id)',
      'git@git.example.com:2222/org/repo;id',
      'git@git.example.com:2222/org/%PATH%',
      'git@git.example.com:2222/org/my repo',
      "git@git.example.com:2222/org/repo' && id",
      'git@git.example.com:2222/org/repo" && id',
      'git@git.example.com:2222/org/repo`id`',
      'git@git.example.com:2222/org/repo\nid',
      'git@git.example.com:2222/org/\x1b[31mrepo',
      'git@git.example.com:2222/org\\repo',
      '-oProxyCommand=id@git.example.com:2222/org/repo',
    ];

    simpleGitMock.mockReturnValue(
      createGitClientMock(vi.fn().mockRejectedValue(new Error('Host key verification failed.')))
    );
    for (const url of unsafePortUrls) {
      const error = await cloneRepo(url).catch((e) => e);
      expect(diagnostics.SKILLS_GIT_CLONE_FAILED.is(error), url).toBe(true);
      expect(error.fix, url).toBe(
        'If 2222 is an SSH port: user@host:path URLs cannot set a port, so Git used port 22. ' +
          'Use the ssh://user@host:port/path URL form.'
      );
    }

    // Auth failures with an unsafe scp host must not embed it in `ssh -T` or `npx skills add`.
    simpleGitMock.mockReset();
    simpleGitMock.mockReturnValueOnce(
      createGitClientMock(vi.fn().mockRejectedValue(new Error('Permission denied (publickey).')))
    );
    const unsafeHostAuth = await cloneRepo("git@host';id;':2222/org/repo.git").catch((e) => e);
    expect(diagnostics.SKILLS_GIT_AUTH_FAILED.is(unsafeHostAuth)).toBe(true);
    expect(unsafeHostAuth.message).toContain('For SSH: Check your SSH keys');
    expect(unsafeHostAuth.message).not.toContain('ssh -T git@');
    expect(unsafeHostAuth.fix).toContain('Use the ssh://user@host:port/path URL form.');
    expect(unsafeHostAuth.fix).not.toContain('npx skills add');

    // Sibling command hints omit or replace unsafe values instead of interpolating them unquoted.
    const unsafeSso = diagnostics.SKILLS_GIT_SAML_SSO_BLOCKED({
      url: 'https://github.com/acme/repo.git',
      sshUrl: 'git@github.com:acme/repo$(id).git',
      host: 'github.com;id',
    });
    expect(unsafeSso.message).not.toContain('npx skills add');
    expect(unsafeSso.message).not.toContain('gh auth status');

    const unsafeUse = diagnostics.SKILLS_MULTIPLE_SKILLS_IN_SOURCE({
      source: 'owner/repo$(id)',
      names: ['evil;id', 'other'],
    });
    expect(unsafeUse.fix).toBe(
      'Examples:\n  skills use <source>@<skill>\n  skills use <source> --skill <skill>'
    );
  });

  describe('env-var token auth', () => {
    const basicHeader = (user: string, token: string) =>
      `AUTHORIZATION: basic ${Buffer.from(`${user}:${token}`).toString('base64')}`;

    it('authenticates GitHub HTTPS clones via GITHUB_TOKEN then GH_TOKEN and respects GH_HOST scoping', async () => {
      vi.stubEnv('GITHUB_TOKEN', 'gh-primary');
      vi.stubEnv('GH_TOKEN', 'gh-fallback');

      const client1 = createGitClientMock(vi.fn().mockResolvedValue(undefined));
      simpleGitMock.mockReturnValueOnce(client1);
      createdDirs.push(await cloneRepo('https://github.com/acme/private-skills.git'));

      expect(client1.clone).toHaveBeenCalledWith(
        'https://github.com/acme/private-skills.git',
        expect.any(String),
        ['--depth', '1', '--']
      );
      expect(client1.env).toHaveBeenCalledWith(
        expect.objectContaining({
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
          GIT_CONFIG_VALUE_0: basicHeader('x-access-token', 'gh-primary'),
        })
      );

      // Falls back to GH_TOKEN when GITHUB_TOKEN is unset.
      vi.stubEnv('GITHUB_TOKEN', undefined);
      const client2 = createGitClientMock(vi.fn().mockResolvedValue(undefined));
      simpleGitMock.mockReturnValueOnce(client2);
      createdDirs.push(await cloneRepo('https://github.com/acme/private-skills.git'));
      expect(client2.env).toHaveBeenCalledWith(
        expect.objectContaining({
          GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
          GIT_CONFIG_VALUE_0: basicHeader('x-access-token', 'gh-fallback'),
        })
      );

      // Scopes strictly to GH_HOST when configured (does not leak to github.com or other hosts).
      vi.stubEnv('GH_HOST', 'github.example.com');
      const gheClient = createGitClientMock(vi.fn().mockResolvedValue(undefined));
      const dotComClient = createGitClientMock(vi.fn().mockResolvedValue(undefined));
      simpleGitMock.mockReturnValueOnce(gheClient).mockReturnValueOnce(dotComClient);

      createdDirs.push(await cloneRepo('https://github.example.com/acme/private-skills.git'));
      createdDirs.push(await cloneRepo('https://github.com/acme/public-skills.git'));

      expect(gheClient.env).toHaveBeenCalledWith(
        expect.objectContaining({
          GIT_CONFIG_KEY_0: 'http.https://github.example.com/.extraheader',
          GIT_CONFIG_VALUE_0: basicHeader('x-access-token', 'gh-fallback'),
        })
      );
      expect(dotComClient.env.mock.calls[0]![0]).not.toHaveProperty('GIT_CONFIG_COUNT');
    });

    it('authenticates GitLab HTTPS clones via GITLAB_TOKEN (oauth2) then CI_JOB_TOKEN (gitlab-ci-token) with CI_SERVER_URL scoping', async () => {
      vi.stubEnv('GITLAB_TOKEN', 'glpat-secret');
      vi.stubEnv('CI_JOB_TOKEN', 'glcbt-secret');

      // GITLAB_TOKEN overrides auto-injected CI_JOB_TOKEN and uses oauth2.
      const patClient = createGitClientMock(vi.fn().mockResolvedValue(undefined));
      simpleGitMock.mockReturnValueOnce(patClient);
      createdDirs.push(await cloneRepo('https://gitlab.com/group/private.git'));
      expect(patClient.env).toHaveBeenCalledWith(
        expect.objectContaining({
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'http.https://gitlab.com/.extraheader',
          GIT_CONFIG_VALUE_0: basicHeader('oauth2', 'glpat-secret'),
        })
      );

      // Falls back to CI_JOB_TOKEN with gitlab-ci-token username.
      vi.stubEnv('GITLAB_TOKEN', undefined);
      const jobClient = createGitClientMock(vi.fn().mockResolvedValue(undefined));
      simpleGitMock.mockReturnValueOnce(jobClient);
      createdDirs.push(await cloneRepo('https://gitlab.com/group/private.git'));
      expect(jobClient.env).toHaveBeenCalledWith(
        expect.objectContaining({
          GIT_CONFIG_KEY_0: 'http.https://gitlab.com/.extraheader',
          GIT_CONFIG_VALUE_0: basicHeader('gitlab-ci-token', 'glcbt-secret'),
        })
      );

      // Self-hosted GitLab requires matching HTTPS CI_SERVER_URL and never leaks to gitlab.com or http://.
      vi.stubEnv('CI_SERVER_URL', 'https://gitlab.corp.example/');
      const selfHostedClient = createGitClientMock(vi.fn().mockResolvedValue(undefined));
      const gitlabComClient = createGitClientMock(vi.fn().mockResolvedValue(undefined));
      simpleGitMock.mockReturnValueOnce(selfHostedClient).mockReturnValueOnce(gitlabComClient);

      createdDirs.push(await cloneRepo('https://gitlab.corp.example/group/private.git'));
      createdDirs.push(await cloneRepo('https://gitlab.com/group/public.git'));

      expect(selfHostedClient.env).toHaveBeenCalledWith(
        expect.objectContaining({
          GIT_CONFIG_KEY_0: 'http.https://gitlab.corp.example/.extraheader',
          GIT_CONFIG_VALUE_0: basicHeader('gitlab-ci-token', 'glcbt-secret'),
        })
      );
      expect(gitlabComClient.env.mock.calls[0]![0]).not.toHaveProperty('GIT_CONFIG_COUNT');

      // Non-HTTPS CI_SERVER_URL disables GitLab token injection (does not fall back to gitlab.com).
      vi.stubEnv('CI_SERVER_URL', 'http://gitlab.corp.example');
      const insecureClient = createGitClientMock(vi.fn().mockResolvedValue(undefined));
      simpleGitMock.mockReturnValueOnce(insecureClient);
      createdDirs.push(await cloneRepo('https://gitlab.com/group/public.git'));
      expect(insecureClient.env.mock.calls[0]![0]).not.toHaveProperty('GIT_CONFIG_COUNT');
    });

    it('never leaks tokens to non-matching hosts, non-HTTPS URLs, or URLs with embedded credentials', async () => {
      vi.stubEnv('GITHUB_TOKEN', 'gh-secret');
      vi.stubEnv('GITLAB_TOKEN', 'gl-secret');

      for (const url of [
        'http://github.com/acme/repo.git',
        'git@github.com:acme/repo.git',
        'https://github.com:8443/acme/repo.git',
        'https://github.com.evil.example/acme/repo.git',
        'https://github.com\\@evil.example/acme/repo.git',
        'https://user:pass@github.com/acme/repo.git',
        'https://gitlab.corp.example/group/repo.git',
        'https://bitbucket.org/acme/repo.git',
      ]) {
        const client = createGitClientMock(vi.fn().mockResolvedValue(undefined));
        simpleGitMock.mockReturnValueOnce(client);
        createdDirs.push(await cloneRepo(url));
        expect(client.env.mock.calls[0]![0], url).not.toHaveProperty('GIT_CONFIG_COUNT');
      }
    });

    it('threads token auth into sparse clone, bare-SHA fetch, submodules, and getRemoteHeadCommit', async () => {
      vi.stubEnv('GITHUB_TOKEN', 'gh-token-123');
      const expectedHeader = basicHeader('x-access-token', 'gh-token-123');

      const mockGitExec = (stdout = '') =>
        execFileMock.mockImplementationOnce(
          (
            _file: string,
            _args: string[],
            _options: unknown,
            callback: (...args: unknown[]) => void
          ) => {
            callback(null, { stdout, stderr: '' });
          }
        );

      // Sparse clone (`trySparseClone`): clone, ancestor ls-tree, subpath ls-tree, sparse-checkout set, checkout.
      mockGitExec();
      mockGitExec('');
      mockGitExec('');
      mockGitExec();
      mockGitExec();
      const sparseDir = await cloneRepo('https://github.com/acme/private.git', undefined, {
        subpath: 'skills/a',
      });
      createdDirs.push(sparseDir);
      expect(execFileMock).toHaveBeenCalledTimes(5);
      expect(execFileMock.mock.calls[0]![2]).toEqual(
        expect.objectContaining({
          env: expect.objectContaining({
            GIT_CONFIG_COUNT: '1',
            GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
            GIT_CONFIG_VALUE_0: expectedHeader,
          }),
        })
      );

      // Subsequent submodule fetch inherits token auth from the clone context.
      const submoduleClient = createGitClientMock(vi.fn());
      simpleGitMock.mockReturnValueOnce(submoduleClient);
      await fetchSubmodules(sparseDir);
      expect(submoduleClient.env).toHaveBeenCalledWith(
        expect.objectContaining({
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
          GIT_CONFIG_VALUE_0: expectedHeader,
        })
      );

      // Bare-SHA fallback (`cloneAtSha`).
      const branchClone = vi
        .fn()
        .mockRejectedValue(
          new Error(`fatal: Remote branch ${FULL_SHA} not found in upstream origin`)
        );
      const shaClient = Object.assign(createGitClientMock(vi.fn()), {
        init: vi.fn().mockResolvedValue(undefined),
        fetch: vi.fn().mockResolvedValue(undefined),
        checkout: vi.fn().mockResolvedValue(undefined),
      });
      simpleGitMock
        .mockReturnValueOnce(createGitClientMock(branchClone))
        .mockReturnValueOnce(shaClient);
      createdDirs.push(await cloneRepo('https://github.com/acme/private.git', FULL_SHA));
      expect(shaClient.env).toHaveBeenCalledWith(
        expect.objectContaining({
          GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
          GIT_CONFIG_VALUE_0: expectedHeader,
        })
      );

      // `getRemoteHeadCommit` (`git ls-remote`).
      execFileMock.mockReset();
      mockGitExec(`${FULL_SHA}\tHEAD\n`);
      expect(await getRemoteHeadCommit('https://github.com/acme/private.git')).toBe(FULL_SHA);
      expect(execFileMock.mock.calls[0]![2]).toEqual(
        expect.objectContaining({
          env: expect.objectContaining({
            GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
            GIT_CONFIG_VALUE_0: expectedHeader,
          }),
        })
      );
    });

    it('preserves caller GIT_CONFIG_COUNT entries and respects an explicit caller extraheader', async () => {
      vi.stubEnv('GITHUB_TOKEN', 'gh-secret');
      vi.stubEnv('GIT_CONFIG_COUNT', '1');
      vi.stubEnv('GIT_CONFIG_KEY_0', 'http.sslVerify');
      vi.stubEnv('GIT_CONFIG_VALUE_0', 'false');

      const appendedClient = createGitClientMock(vi.fn().mockResolvedValue(undefined));
      simpleGitMock.mockReturnValueOnce(appendedClient);
      createdDirs.push(await cloneRepo('https://github.com/acme/private.git'));

      expect(appendedClient.env).toHaveBeenCalledWith(
        expect.objectContaining({
          GIT_CONFIG_COUNT: '2',
          GIT_CONFIG_KEY_0: 'http.sslVerify',
          GIT_CONFIG_VALUE_0: 'false',
          GIT_CONFIG_KEY_1: 'http.https://github.com/.extraheader',
          GIT_CONFIG_VALUE_1: basicHeader('x-access-token', 'gh-secret'),
        })
      );

      // Caller already provided an extraheader for the same origin -> do not duplicate.
      vi.stubEnv('GIT_CONFIG_KEY_0', 'http.https://github.com/.extraheader');
      vi.stubEnv('GIT_CONFIG_VALUE_0', 'AUTHORIZATION: basic Y2FsbGVy');
      const callerHeaderClient = createGitClientMock(vi.fn().mockResolvedValue(undefined));
      simpleGitMock.mockReturnValueOnce(callerHeaderClient);
      createdDirs.push(await cloneRepo('https://github.com/acme/private.git'));

      const env = callerHeaderClient.env.mock.calls[0]![0] as NodeJS.ProcessEnv;
      expect(env.GIT_CONFIG_COUNT).toBe('1');
      expect(env.GIT_CONFIG_VALUE_0).toBe('AUTHORIZATION: basic Y2FsbGVy');
      expect(env.GIT_CONFIG_KEY_1).toBeUndefined();
    });

    it('retries without the injected token on auth failure and redacts leaked tokens in errors', async () => {
      vi.stubEnv('GITHUB_TOKEN', 'gh-stale-token');

      // Stale token fails with 401 -> ambient retry succeeds without GIT_CONFIG_COUNT.
      const failingTokenClient = createGitClientMock(
        vi.fn().mockRejectedValue(new Error('fatal: Authentication failed'))
      );
      const ambientClient = createGitClientMock(vi.fn().mockResolvedValue(undefined));
      simpleGitMock.mockReturnValueOnce(failingTokenClient).mockReturnValueOnce(ambientClient);

      createdDirs.push(await cloneRepo('https://github.com/acme/public.git'));
      expect(failingTokenClient.env).toHaveBeenCalledWith(
        expect.objectContaining({ GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader' })
      );
      expect(ambientClient.env.mock.calls[0]![0]).not.toHaveProperty('GIT_CONFIG_COUNT');

      // Non-auth error containing raw or base64 token is redacted before surfacing.
      const secret = 'ghp_super_secret_token_999';
      const encoded = Buffer.from(`x-access-token:${secret}`).toString('base64');
      vi.stubEnv('GITHUB_TOKEN', secret);
      const leakyClient = createGitClientMock(
        vi
          .fn()
          .mockRejectedValue(
            new Error(`fatal: debug header AUTHORIZATION: basic ${encoded} (raw ${secret})`)
          )
      );
      simpleGitMock.mockReturnValueOnce(leakyClient);

      let caught: unknown;
      try {
        await cloneRepo('https://github.com/acme/private.git');
      } catch (error) {
        caught = error;
      }
      expect(diagnostics.SKILLS_GIT_CLONE_FAILED.is(caught)).toBe(true);
      const message = caught instanceof Error ? caught.message : String(caught);
      expect(message).not.toContain(secret);
      expect(message).not.toContain(encoded);
      expect(message).toContain('[REDACTED]');
    });

    it('reports why the retry without the token failed unless it is also an auth failure', async () => {
      vi.stubEnv('GITHUB_TOKEN', 'gh-stale-token');
      // gh is not logged in and SSH has no key.
      execFileMock.mockImplementation(
        (_file: string, _args: string[], _options: unknown, callback: (error: Error) => void) => {
          callback(new Error('gh: not logged in'));
        }
      );
      const failingClient = (error: Error) => createGitClientMock(vi.fn().mockRejectedValue(error));
      simpleGitMock.mockReturnValue(failingClient(new Error('Permission denied (publickey).')));

      const tokenError = new Error('fatal: Authentication failed');
      const cloneWithRetryError = (retryError: Error) => {
        simpleGitMock
          .mockReturnValueOnce(failingClient(tokenError))
          .mockReturnValueOnce(failingClient(retryError));
        return cloneRepo('https://github.com/acme/public.git', 'typo').catch((e) => e);
      };

      const missingRef = new Error('fatal: Remote branch typo not found in upstream origin');
      const missingRefFailure = await cloneWithRetryError(missingRef);
      expect(missingRefFailure.code).toBe('SKILLS_GIT_CLONE_FAILED');
      expect(missingRefFailure.message).toContain(missingRef.message);
      expect(missingRefFailure.cause).toBe(missingRef);

      const timeout = new Error('block timeout reached');
      const timeoutFailure = await cloneWithRetryError(timeout);
      expect(timeoutFailure.code).toBe('SKILLS_GIT_CLONE_TIMEOUT');
      expect(timeoutFailure.cause).toBe(timeout);

      const authFailure = await cloneWithRetryError(
        new Error("fatal: could not read Username for 'https://github.com'")
      );
      expect(authFailure.code).toBe('SKILLS_GIT_AUTH_FAILED');
      expect(authFailure.cause).toBe(tokenError);
    });

    it('accepts injected http.<origin>/.extraheader in real simple-git v4', async () => {
      const { execFileSync } =
        await vi.importActual<typeof import('child_process')>('child_process');
      const { simpleGit: realSimpleGit } =
        await vi.importActual<typeof import('simple-git')>('simple-git');
      simpleGitMock.mockImplementation((...args: Parameters<typeof realSimpleGit>) =>
        realSimpleGit(...args)
      );

      const fixtureRoot = mkdtempSync(join(tmpdir(), 'skills-token-auth-real-'));
      createdDirs.push(fixtureRoot);
      const sourceDir = join(fixtureRoot, 'repo');
      mkdirSync(sourceDir);
      const gitEnv: NodeJS.ProcessEnv = {
        ...process.env,
        GIT_CONFIG_GLOBAL: join(fixtureRoot, 'global.gitconfig'),
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'skills-test',
        GIT_AUTHOR_EMAIL: 'skills-test@example.com',
        GIT_COMMITTER_NAME: 'skills-test',
        GIT_COMMITTER_EMAIL: 'skills-test@example.com',
      };
      const fakeRemote = 'https://github.com/acme/demo.git';
      writeFileSync(
        join(fixtureRoot, 'global.gitconfig'),
        `[url "${pathToFileURL(sourceDir).href}"]\n  insteadOf = ${fakeRemote}\n`
      );
      execFileSync('git', ['-C', sourceDir, 'init', '-q'], { env: gitEnv });
      writeFileSync(join(sourceDir, 'SKILL.md'), '---\nname: demo\ndescription: demo\n---\n');
      execFileSync('git', ['-C', sourceDir, 'add', 'SKILL.md'], { env: gitEnv });
      execFileSync('git', ['-C', sourceDir, 'commit', '-q', '-m', 'init'], { env: gitEnv });

      vi.stubEnv('GIT_CONFIG_GLOBAL', join(fixtureRoot, 'global.gitconfig'));
      vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
      vi.stubEnv('GITHUB_TOKEN', 'ghp_real_simple_git_test');

      const cloneDir = await cloneRepo(fakeRemote);
      createdDirs.push(cloneDir);
      // Remote URL saved in cloned .git/config must remain bare (no credentials).
      const remoteUrl = execFileSync(
        'git',
        ['-C', cloneDir, 'config', '--local', '--get', 'remote.origin.url'],
        { encoding: 'utf8', env: gitEnv }
      ).trim();
      expect(remoteUrl).toBe(fakeRemote);
    });
  });

  function mockShaFallback(fetchError: Error) {
    const primaryClone = vi
      .fn()
      .mockRejectedValue(
        new Error(`fatal: Remote branch ${FULL_SHA} not found in upstream origin`)
      );
    const shaClient = Object.assign(createGitClientMock(vi.fn()), {
      init: vi.fn().mockResolvedValue(undefined),
      fetch: vi.fn().mockRejectedValue(fetchError),
      checkout: vi.fn().mockResolvedValue(undefined),
    });
    simpleGitMock
      .mockReturnValueOnce(createGitClientMock(primaryClone))
      .mockReturnValueOnce(shaClient);
    return shaClient;
  }

  it('reports the SHA fetch error when the fallback fails', async () => {
    const fetchError = new Error(
      "fatal: unable to access 'https://gitlab.com/group/repo.git/': SSL connection timeout"
    );
    const shaClient = mockShaFallback(fetchError);

    const error = await cloneRepo('https://gitlab.com/group/repo.git', FULL_SHA).catch((e) => e);

    expect(shaClient.fetch).toHaveBeenCalledWith(['--depth', '1', 'origin', FULL_SHA]);
    expect(diagnostics.SKILLS_GIT_CLONE_FAILED.is(error)).toBe(true);
    expect(error.message).toContain('SSL connection timeout');
    expect(error.message).not.toContain('not found in upstream origin');
    expect(error.cause).toBe(fetchError);
  });

  it('reports a timeout when the SHA fetch fallback times out', async () => {
    const fetchError = new Error('block timeout reached');
    mockShaFallback(fetchError);

    const error = await cloneRepo('https://gitlab.com/group/repo.git', FULL_SHA).catch((e) => e);

    expect(diagnostics.SKILLS_GIT_CLONE_TIMEOUT.is(error)).toBe(true);
    expect(error.cause).toBe(fetchError);
  });
});

describe('gitRemoteHost', () => {
  it.each([
    ['https://github.com/acme/skills.git', 'github.com'],
    ['https://GitHub.com./acme/skills', 'github.com'],
    ['https://example.com:8443/acme/skills.git', 'example.com'],
    ['http://10.0.0.5/repo.git', '10.0.0.5'],
    ['ssh://git@gitlab.example.com:2222/acme/skills.git', 'gitlab.example.com'],
    ['ssh://git@[0:0:0:0:0:0:0:1]:22/acme/skills.git', '[::1]'],
    ['git://example.org/skills.git', 'example.org'],
    ['git@github.com:acme/skills.git', 'github.com'],
    ['git@GitHub.com.:acme/skills.git', 'github.com'],
    ['github.com:acme/skills.git', 'github.com'],
    ['git@[::1]:acme/skills.git', '[::1]'],
    ['git@[0:0:0:0:0:0:0:1]:acme/skills.git', '[::1]'],
    ['file:///srv/git/skills.git', ''],
    ['file://localhost/srv/git/skills.git', ''],
    ['/srv/git/skills.git', ''],
    ['../skills.git', ''],
    ['C:\\repos\\skills', ''],
    ['file://github.com/srv/git/skills.git', null],
    ['ssh:///local/path', null],
    ['github.com::https://attacker.example/x.git', null],
    ['ext::sh -c id', null],
    ['-oProxyCommand=evil@github.com:acme/skills.git', null],
    ['git@[invalid]:acme/skills.git', null],
    ['git@:acme/skills.git', null],
    ['a@b@github.com:acme/skills.git', null],
    ['https://[invalid', null],
    ['https://github.com\\@attacker.example/x.git', null],
    ['ssh://github.com\\@attacker.example/x.git', null],
    ['https://attacker.example\t@github.com/x.git', null],
    [' https://github.com/acme/skills.git', null],
    ['https://github.com/acme/skills.git\n', null],
    ['git@git hub.com:acme/skills.git', null],
    ['', null],
  ])('reads the host of %j', (url, host) => {
    expect(gitRemoteHost(url)).toBe(host);
  });
});

describe('isSameHostSubmoduleUrl', () => {
  it('accepts the repository host in any URL form or port', () => {
    expect(isSameHostSubmoduleUrl('git@github.com:acme/lib.git', 'github.com')).toBe(true);
    expect(isSameHostSubmoduleUrl('https://github.com/acme/lib', 'github.com')).toBe(true);
    expect(isSameHostSubmoduleUrl('https://example.com:8443/acme/lib', 'example.com')).toBe(true);
    expect(isSameHostSubmoduleUrl('ssh://git@example.com:22/acme/lib.git', 'example.com')).toBe(
      true
    );
    expect(isSameHostSubmoduleUrl('git@[0:0:0:0:0:0:0:1]:acme/lib.git', '[::1]')).toBe(true);
  });

  it('rejects other hosts and unreadable URLs', () => {
    expect(isSameHostSubmoduleUrl('ssh://attacker.example/x', 'github.com')).toBe(false);
    expect(isSameHostSubmoduleUrl('https://github.com.attacker.example/x', 'github.com')).toBe(
      false
    );
    expect(isSameHostSubmoduleUrl('file://github.com/share/repo', 'github.com')).toBe(false);
    expect(isSameHostSubmoduleUrl('/etc/repo', 'github.com')).toBe(false);
    expect(isSameHostSubmoduleUrl('https://[invalid', 'github.com')).toBe(false);
    expect(isSameHostSubmoduleUrl('https://github.com/acme/lib', null)).toBe(false);
  });
});

describe('isCommitSha', () => {
  it('matches a full 40-character hex SHA', () => {
    expect(isCommitSha(FULL_SHA)).toBe(true);
    expect(isCommitSha('abcdef0123456789abcdef0123456789abcdef01')).toBe(true);
  });

  it('rejects a 40-character string containing non-hex characters', () => {
    expect(isCommitSha('z'.repeat(40))).toBe(false);
    expect(isCommitSha('g0000000000000000000000000000000000000000'.slice(0, 40))).toBe(false);
  });

  it('rejects abbreviated SHAs (not fetchable by the protocol)', () => {
    expect(isCommitSha('6c6076a')).toBe(false);
    expect(isCommitSha('6c6076a293')).toBe(false);
  });

  it('rejects branch and tag names', () => {
    expect(isCommitSha('main')).toBe(false);
    expect(isCommitSha('v1.2.3')).toBe(false);
    expect(isCommitSha('deadbeef')).toBe(false); // hex but only 8 chars
    expect(isCommitSha('release/2.0')).toBe(false);
  });
});

describe('isMissingRefError', () => {
  it('matches the clone --branch missing-ref message', () => {
    expect(isMissingRefError(`fatal: Remote branch ${FULL_SHA} not found in upstream origin`)).toBe(
      true
    );
  });

  it('matches the fetch shorthand missing-ref message', () => {
    expect(isMissingRefError("fatal: couldn't find remote ref deadbeef")).toBe(true);
  });

  it('matches the server-side fetch-by-SHA rejection', () => {
    expect(isMissingRefError(`fatal: remote error: upload-pack: not our ref ${FULL_SHA}`)).toBe(
      true
    );
  });

  it('does not match unrelated errors', () => {
    expect(isMissingRefError('fatal: Authentication failed')).toBe(false);
    expect(isMissingRefError('fatal: unable to access: timed out')).toBe(false);
  });
});

describe('normalizeSparseSubpath', () => {
  it('trims leading and trailing slashes from valid subpaths', () => {
    expect(normalizeSparseSubpath('skills/my-skill')).toBe('skills/my-skill');
    expect(normalizeSparseSubpath('/skills/my-skill/')).toBe('skills/my-skill');
    expect(normalizeSparseSubpath('///skills/my-skill///')).toBe('skills/my-skill');
  });

  it('rejects long internal slash runs followed by a non-slash in linear time', () => {
    const withinLimit = `a${'/'.repeat(4000)}b`;
    const overLimit = `a${'/'.repeat(100_000)}b`;

    const start = performance.now();
    expect(normalizeSparseSubpath(withinLimit)).toBeNull();
    expect(normalizeSparseSubpath(overLimit)).toBeNull();
    expect(performance.now() - start).toBeLessThan(100);
  });
});

describe('formatSubmoduleWarningUrl', () => {
  it.each([
    ['https://user:SECRET@host.example/org/repo.git', 'https://host.example/org/repo.git'],
    ['https://token@host.example/org/repo.git', 'https://host.example/org/repo.git'],
    ['http://user:p@ss@host.example/org/repo.git', 'http://host.example/org/repo.git'],
    ['https://user:p@ss@host.example/org/repo@v2', 'https://host.example/org/repo@v2'],
    ['https://host.example/org/repo@v2', 'https://host.example/org/repo@v2'],
    [
      'https://user:SECRET@host.example:8443/org/repo.git',
      'https://host.example:8443/org/repo.git',
    ],
    ['https://user:SECRET@[::1]:8443/org/repo.git', 'https://[::1]:8443/org/repo.git'],
    ['https://user:SECRET@host.example/a b.git', 'https://host.example/a b.git'],
    ['https://user:SEC RET@host.example/repo.git', 'https://host.example/repo.git'],
    ['https://user:SECRET\\@attacker.example/x.git', 'https://attacker.example/x.git'],
    ['https://user:SECRET\t@attacker.example/x.git', 'https://attacker.example/x.git'],
    ['https://user:SECRET@host.example?foo=bar', 'https://host.example?foo=bar'],
    ['https://user:SECRET@host.example#frag', 'https://host.example#frag'],
    ['ssh://git:SECRET@attacker.example/x.git', 'ssh://attacker.example/x.git'],
    [
      'file://user:SECRET@attacker.example/share/repo.git',
      'file://attacker.example/share/repo.git',
    ],
    ['file:///srv/git/user@host/repo.git', 'file:///srv/git/user@host/repo.git'],
    ['user:SECRET@attacker.example:org/repo.git', 'attacker.example:org/repo.git'],
    ['token@attacker.example:org/repo.git', 'attacker.example:org/repo.git'],
    ['user:p@ss@attacker.example:org/repo.git', 'attacker.example:org/repo.git'],
    ['user:SECRET@attacker.example:org/a b.git', 'attacker.example:org/a b.git'],
    ['user:SECRET@[::1]:org/repo.git', '[::1]:org/repo.git'],
    ['user:SECRET@attacker.example:repo@v2.git', 'attacker.example:repo@v2.git'],
    ['attacker.example:repo@v2.git', 'attacker.example:repo@v2.git'],
    [
      'helper::https://user:SECRET@attacker.example/x.git',
      'helper::https://attacker.example/x.git',
    ],
    ['helper::user:SECRET@attacker.example:x.git', 'helper::attacker.example:x.git'],
    ['../org/repo@v2', '../org/repo@v2'],
    ['/srv/git/user@host/repo:1', '/srv/git/user@host/repo:1'],
    ['C:\\repos\\user@corp\\repo', 'C:\\repos\\user@corp\\repo'],
    ['\x1b[31mhttps://user:SECRET@attacker.example/evil.git', 'https://attacker.example/evil.git'],
    ['https://user:SECRET\x1b[0m@attacker.example/evil.git', 'https://attacker.example/evil.git'],
    [
      'https://user:SECRET\x1b]0;a/b\x07@attacker.example/evil.git',
      'https://attacker.example/evil.git',
    ],
    ['user:SECRET\x1b]0;a/b\x07@attacker.example:evil.git', 'attacker.example:evil.git'],
  ])('redacts credentials and sanitizes %j -> %j', (input, expected) => {
    const formatted = formatSubmoduleWarningUrl(input);
    expect(formatted).toBe(expected);
    expect(formatted).not.toContain('SECRET');
    expect(formatted).not.toContain('\x1b');
    expect(formatted).not.toContain('\x07');
  });

  it('redacts userinfo longer than the warning URL length bound before truncating', () => {
    const secret = 'S'.repeat(1000);
    const httpsResult = formatSubmoduleWarningUrl(
      `https://user:${secret}@attacker.example/repo.git`
    );
    expect(httpsResult).toBe('https://attacker.example/repo.git');
    expect(httpsResult).not.toContain('SSSS');

    const scpResult = formatSubmoduleWarningUrl(`user:${secret}@attacker.example:org/repo.git`);
    expect(scpResult).toBe('attacker.example:org/repo.git');
    expect(scpResult).not.toContain('SSSS');

    const longPathResult = formatSubmoduleWarningUrl(
      `https://user:SECRET@attacker.example/${'a'.repeat(1000)}`
    );
    expect(longPathResult.startsWith('https://attacker.example/')).toBe(true);
    expect(longPathResult.endsWith('...')).toBe(true);
    expect(longPathResult.length).toBeLessThanOrEqual(515);
    expect(longPathResult).not.toContain('SECRET');
  });

  it('redacts pathological inputs in linear time', () => {
    const manyAts = `https://${'@'.repeat(50_000)}attacker.example/repo.git`;
    const longUser = `https://user:${'a'.repeat(50_000)}@attacker.example/repo.git`;
    const manyHelpers = `${'a::'.repeat(20_000)}https://user:SECRET@attacker.example/repo.git`;

    const start = performance.now();
    expect(formatSubmoduleWarningUrl(manyAts)).toBe('https://attacker.example/repo.git');
    expect(formatSubmoduleWarningUrl(longUser)).toBe('https://attacker.example/repo.git');
    expect(formatSubmoduleWarningUrl(manyHelpers).endsWith('...')).toBe(true);
    expect(performance.now() - start).toBeLessThan(100);
  });
});

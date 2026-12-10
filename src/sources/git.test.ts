import { rmSync } from 'fs';
import { devNull } from 'os';
import { resolve } from 'path';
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
  isCommitSha,
  isGitHubHttpsCloneUrl,
  isGitHubSsoAuthError,
  isMissingRefError,
  normalizeSparseSubpath,
  parseGitHubRepoUrl,
} from './git.ts';

function createGitClientMock(clone: ReturnType<typeof vi.fn>) {
  const client = {
    clone,
    env: vi.fn(),
    cwd: vi.fn(),
    submoduleUpdate: vi.fn(),
  };
  client.env.mockReturnValue(client);
  client.cwd.mockResolvedValue(client);
  client.submoduleUpdate.mockResolvedValue(undefined);
  return client;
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
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of createdDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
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

  it('allows the hard-coded LFS filter overrides required for clone', async () => {
    vi.stubEnv('EDITOR', 'skills-test-editor');
    vi.stubEnv('GIT_ASKPASS', 'skills-test-askpass');
    vi.stubEnv('PAGER', 'skills-test-pager');
    const clone = vi.fn().mockResolvedValue(undefined);
    const client = createGitClientMock(clone);
    const submoduleClient = createGitClientMock(vi.fn());
    simpleGitMock.mockReturnValueOnce(client).mockReturnValueOnce(submoduleClient);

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
        allowConfig: expect.arrayContaining(['filter.lfs.required']),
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
    expect(submoduleClient.cwd).toHaveBeenCalledWith(tempDir);
    expect(submoduleClient.submoduleUpdate).toHaveBeenCalledWith([
      '--init',
      '--recursive',
      '--depth',
      '1',
    ]);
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

    const expected = expect.objectContaining({
      GIT_EXEC_PATH: resolve('.githooks'),
      GIT_TEMPLATE_DIR: resolve('templates'),
      GIT_CONFIG_GLOBAL: resolve('.gitconfig'),
      GIT_CONFIG_SYSTEM: '',
    });
    expect(client.env).toHaveBeenCalledWith(expected);
    expect(submoduleClient.env).toHaveBeenCalledWith(expected);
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

    expect(submoduleClient.env).toHaveBeenCalledWith(
      expect.objectContaining({ GIT_ALLOW_PROTOCOL: 'https:http:ssh:git' })
    );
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

    const submoduleClient = createGitClientMock(vi.fn());
    simpleGitMock
      .mockReturnValueOnce(createGitClientMock(primaryClone))
      .mockReturnValueOnce(submoduleClient);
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
    expect(submoduleClient.submoduleUpdate).toHaveBeenCalledWith([
      '--init',
      '--recursive',
      '--depth',
      '1',
    ]);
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

import { execFile } from 'child_process';
import { existsSync } from 'fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findCloneRoot, markClone, unmarkClone } from '../src/sources/clone-marker.ts';
import { cleanupTempDir, cloneRepo } from '../src/sources/git.ts';

function runGit(args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { env, encoding: 'utf8' }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

describe('cloneRepo transport allowlist', () => {
  const tempDirs: string[] = [];
  const originalEnv = {
    GIT_ALLOW_PROTOCOL: process.env.GIT_ALLOW_PROTOCOL,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  };

  afterEach(async () => {
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it('overrides inherited allowances for command-capable transports', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skills-transport-test-'));
    tempDirs.push(root);
    const globalConfig = join(root, 'global.gitconfig');

    await writeFile(
      globalConfig,
      '[protocol "skills-test"]\n  allow = always\n[protocol "fd"]\n  allow = always\n'
    );

    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    process.env.GIT_CONFIG_NOSYSTEM = '1';

    const configuredAllowance = await runGit(
      ['config', '--global', '--get', 'protocol.skills-test.allow'],
      process.env
    );
    expect(configuredAllowance.trim()).toBe('always');

    // Make sure user's env doesn't bypass our allow list
    process.env.GIT_ALLOW_PROTOCOL = 'skills-test:ext:fd';
    await expect(cloneRepo('skills-test::fixture')).rejects.toThrow(/transport .* not allowed/i);
    await expect(cloneRepo('ext::git-remote-skills-test')).rejects.toThrow(
      'Unsupported Git transport: ext'
    );
    await expect(cloneRepo('fd::3')).rejects.toThrow(/transport .* not allowed/i);
  });

  it('does not clone file: submodules declared by a cloned repository', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skills-submodule-test-'));
    tempDirs.push(root);
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: join(root, 'empty.gitconfig'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'skills-test',
      GIT_AUTHOR_EMAIL: 'skills-test@example.com',
      GIT_COMMITTER_NAME: 'skills-test',
      GIT_COMMITTER_EMAIL: 'skills-test@example.com',
    };
    // Test fixtures need the file transport to build the parent repository.
    const fixtureEnv = { ...gitEnv, GIT_ALLOW_PROTOCOL: 'file' };
    await writeFile(gitEnv.GIT_CONFIG_GLOBAL, '');

    const child = join(root, 'child');
    const parent = join(root, 'parent');
    for (const dir of [child, parent]) {
      await mkdir(dir);
      await runGit(['-C', dir, 'init', '-q'], gitEnv);
    }
    await writeFile(join(child, 'secret.txt'), 'local data');
    await runGit(['-C', child, 'add', '.'], gitEnv);
    await runGit(['-C', child, 'commit', '-q', '-m', 'child'], gitEnv);

    await writeFile(join(parent, 'SKILL.md'), '---\nname: parent\ndescription: parent\n---\n');
    await runGit(['-C', parent, 'add', '.'], gitEnv);
    await runGit(['-C', parent, 'commit', '-q', '-m', 'parent'], gitEnv);
    await runGit(
      ['-C', parent, 'submodule', 'add', '-q', pathToFileURL(child).href, 'vendor'],
      fixtureEnv
    );
    await runGit(['-C', parent, 'commit', '-q', '-m', 'add submodule'], gitEnv);

    delete process.env.GIT_ALLOW_PROTOCOL;
    process.env.GIT_CONFIG_GLOBAL = gitEnv.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // The top-level file:// clone succeeds, but its file: submodule is skipped.
    const cloneDir = await cloneRepo(pathToFileURL(parent).href);
    try {
      expect(await readFile(join(cloneDir, 'SKILL.md'), 'utf8')).toContain('name: parent');
      expect(existsSync(join(cloneDir, 'vendor', 'secret.txt'))).toBe(false);
      expect(warn).toHaveBeenCalledWith(
        'Warning: failed to initialize Git submodules; installed skills may be incomplete.'
      );
    } finally {
      warn.mockRestore();
      await cleanupTempDir(cloneDir);
    }
  });

  it('clones successfully when the configured LFS filter executable is unavailable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skills-lfs-test-'));
    tempDirs.push(root);
    const source = join(root, 'source');
    const globalConfig = join(root, 'global.gitconfig');

    await runGit(['init', source], process.env);
    await runGit(['config', 'user.email', 'skills-test@example.com'], {
      ...process.env,
      GIT_DIR: join(source, '.git'),
    });
    await runGit(['config', 'user.name', 'Skills Test'], {
      ...process.env,
      GIT_DIR: join(source, '.git'),
    });
    await writeFile(join(source, '.gitattributes'), '*.bin filter=lfs\n');
    await writeFile(join(source, 'asset.bin'), 'not-an-lfs-pointer\n');
    await runGit(['-C', source, 'add', '.'], process.env);
    await runGit(['-C', source, 'commit', '-m', 'fixture'], process.env);
    const expectedContents = await runGit(['-C', source, 'show', 'HEAD:asset.bin'], process.env);

    await writeFile(
      globalConfig,
      `[filter "lfs"]\n  required = true\n  smudge = skills-test-missing-lfs smudge -- %f\n  clean = skills-test-missing-lfs clean -- %f\n  process = skills-test-missing-lfs filter-process\n`
    );
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'credential.helper');
    vi.stubEnv('GIT_CONFIG_VALUE_0', '');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
    vi.stubEnv('EDITOR', 'false');
    vi.stubEnv('PAGER', 'cat');

    try {
      const cloneDir = await cloneRepo(source);
      tempDirs.push(cloneDir);

      const actualContents = await readFile(join(cloneDir, 'asset.bin'), 'utf8');
      expect(actualContents.replaceAll('\r\n', '\n')).toBe(
        expectedContents.replaceAll('\r\n', '\n')
      );
      await cleanupTempDir(cloneDir);
      tempDirs.splice(tempDirs.indexOf(cloneDir), 1);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 20_000);

  it('findCloneRoot walks past submodule .git files and returns null after unmarking', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skills-clone-root-'));
    tempDirs.push(root);
    await mkdir(join(root, '.git'));
    await mkdir(join(root, 'skills', 'a'), { recursive: true });
    await mkdir(join(root, 'vendor', 'lib'), { recursive: true });
    await writeFile(join(root, 'vendor', 'lib', '.git'), 'gitdir: ../../.git/modules/lib\n');

    await markClone(root);
    try {
      expect(await findCloneRoot(join(root, 'vendor', 'lib'))).toBe(await realpath(root));
      await unmarkClone(root);
      expect(await findCloneRoot(join(root, 'skills', 'a'))).toBeNull();
    } finally {
      await unmarkClone(root);
    }
  });
});

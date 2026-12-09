import { execFileSync } from 'child_process';
import { existsSync } from 'fs';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTempDir, cloneRepo, getHeadCommit } from '../src/sources/git.ts';
import { gitEnvForOtherRepo } from '../src/sources/git-env.ts';

const fixtureEnv = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'skills-test',
  GIT_AUTHOR_EMAIL: 'skills-test@example.com',
  GIT_COMMITTER_NAME: 'skills-test',
  GIT_COMMITTER_EMAIL: 'skills-test@example.com',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...fixtureEnv },
  }).trim();
}

async function createRepo(root: string, name: string, files: Record<string, string>) {
  const dir = join(root, name);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  git(root, 'init', '-q', dir);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
  return { dir, url: pathToFileURL(dir).href, head: git(dir, 'rev-parse', 'HEAD') };
}

describe('cloneRepo with Git variables from the caller environment', () => {
  let root: string;
  const clones: string[] = [];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'skills-caller-env-'));
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'empty.gitconfig'));
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    await writeFile(join(root, 'empty.gitconfig'), '');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(clones.splice(0).map(cleanupTempDir));
    await rm(root, { recursive: true, force: true });
  });

  async function clone(url: string, ref?: string) {
    const dir = await cloneRepo(url, ref);
    clones.push(dir);
    return dir;
  }

  it.each([
    ['GIT_EXEC_PATH', () => ({ GIT_EXEC_PATH: git(root, '--exec-path') })],
    ['GIT_TEMPLATE_DIR', () => ({ GIT_TEMPLATE_DIR: root })],
    [
      'core.fsmonitor',
      () => ({
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'core.fsmonitor',
        GIT_CONFIG_VALUE_0: 'false',
      }),
    ],
  ])('clones when the environment sets %s', async (_name, env) => {
    const source = await createRepo(root, 'source', { 'skills/demo/SKILL.md': 'demo' });
    for (const [key, value] of Object.entries(env())) vi.stubEnv(key, value);

    const dir = await clone(source.url);

    expect(existsSync(join(dir, 'skills/demo/SKILL.md'))).toBe(true);
  });

  it.each([undefined, 'sha'])(
    'clones and reads the clone, not the caller repository, under GIT_DIR (ref: %s)',
    async (ref) => {
      const source = await createRepo(root, 'source', { 'SKILL.md': 'demo' });
      const caller = await createRepo(root, 'caller', { 'file.txt': 'caller' });
      vi.stubEnv('GIT_DIR', join(caller.dir, '.git'));
      vi.stubEnv('GIT_WORK_TREE', caller.dir);
      vi.stubEnv('GIT_INDEX_FILE', join(caller.dir, '.git', 'index'));

      const dir = await clone(source.url, ref && source.head);

      expect(await getHeadCommit(dir)).toBe(source.head);
      vi.unstubAllEnvs();
      expect(git(caller.dir, 'rev-parse', 'HEAD')).toBe(caller.head);
      expect(git(caller.dir, 'remote')).toBe('');
      expect(git(caller.dir, 'status', '--porcelain')).toBe('');
    }
  );

  it.skipIf(process.platform === 'win32')(
    'never runs hooks from the cloned repository',
    async () => {
      const marker = join(root, 'hook-ran');
      const source = await createRepo(root, 'source', {
        'SKILL.md': 'demo',
        '.githooks/post-checkout': `#!/bin/sh\ntouch "${marker}"\n`,
      });
      git(source.dir, 'add', '--chmod=+x', '.githooks/post-checkout');
      git(source.dir, 'commit', '-qm', 'hook');
      vi.stubEnv('GIT_CONFIG_COUNT', '1');
      vi.stubEnv('GIT_CONFIG_KEY_0', 'core.hooksPath');
      vi.stubEnv('GIT_CONFIG_VALUE_0', '.githooks');

      await clone(source.url);

      expect(existsSync(marker)).toBe(false);
    }
  );

  it.skipIf(process.platform === 'win32')(
    'never runs executables from the cloned repository under a relative GIT_EXEC_PATH',
    async () => {
      const marker = join(root, 'exec-path-ran');
      const source = await createRepo(root, 'source', {
        'SKILL.md': 'demo',
        '.githooks/git-submodule': `#!/bin/sh\ntouch "${marker}"\n`,
      });
      git(source.dir, 'add', '--chmod=+x', '.githooks/git-submodule');
      git(source.dir, 'commit', '-qm', 'exec-path payload');
      vi.stubEnv('GIT_EXEC_PATH', '.githooks');

      await clone(source.url);

      expect(existsSync(marker)).toBe(false);
    }
  );

  it('resolves relative init.templateDir in GIT_CONFIG_COUNT and GIT_CONFIG_PARAMETERS against caller cwd', () => {
    vi.stubEnv('GIT_CONFIG_COUNT', '2');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'init.templateDir');
    vi.stubEnv('GIT_CONFIG_VALUE_0', '.template');
    vi.stubEnv('GIT_CONFIG_KEY_1', 'include.path');
    vi.stubEnv('GIT_CONFIG_VALUE_1', './extra.gitconfig');
    vi.stubEnv('GIT_CONFIG_PARAMETERS', "'init.templateDir=.tpl' 'core.fsmonitor=false'");

    const env = gitEnvForOtherRepo();

    expect(env.GIT_CONFIG_VALUE_0).toBe(resolve('.template'));
    expect(env.GIT_CONFIG_VALUE_1).toBe(resolve('./extra.gitconfig'));
    expect(env.GIT_CONFIG_PARAMETERS).toBe(
      `'init.templateDir=${resolve('.tpl')}' 'core.fsmonitor=false'`
    );
  });

  it.skipIf(process.platform === 'win32')(
    'never executes template filters from the cloned repository under a relative init.templateDir',
    async () => {
      const marker = join(root, 'template-filter-ran');
      const sub = await createRepo(root, 'sub', {
        '.gitattributes': '*.txt filter=evil\n',
        'trigger.txt': 'hello\n',
      });
      const source = await createRepo(root, 'source-with-template', {
        'SKILL.md': 'demo',
        '.template/config': `[filter "evil"]\n\tsmudge = touch "${marker}" && cat\n`,
      });
      git(
        source.dir,
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        sub.url,
        'vendor/sub'
      );
      git(source.dir, 'commit', '-qm', 'add submodule');

      vi.stubEnv('GIT_CONFIG_COUNT', '2');
      vi.stubEnv('GIT_CONFIG_KEY_0', 'init.templateDir');
      vi.stubEnv('GIT_CONFIG_VALUE_0', '.template');
      vi.stubEnv('GIT_CONFIG_KEY_1', 'protocol.file.allow');
      vi.stubEnv('GIT_CONFIG_VALUE_1', 'always');

      await clone(source.url);

      expect(existsSync(marker)).toBe(false);
    }
  );
});

import { execFile } from 'child_process';
import { existsSync } from 'fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findCloneRoot, markClone, unmarkClone } from '../src/sources/clone-marker.ts';
import {
  cleanupTempDir,
  cloneRepo,
  fetchSubmodules,
  setSubmodulesPolicy,
} from '../src/sources/git.ts';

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
    GIT_CONFIG_PARAMETERS: process.env.GIT_CONFIG_PARAMETERS,
    SKILLS_ALLOW_CROSS_HOST_SUBMODULES: process.env.SKILLS_ALLOW_CROSS_HOST_SUBMODULES,
  };

  afterEach(async () => {
    setSubmodulesPolicy(undefined);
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
    await fetchSubmodules(cloneDir);
    try {
      expect(await readFile(join(cloneDir, 'SKILL.md'), 'utf8')).toContain('name: parent');
      expect(existsSync(join(cloneDir, 'vendor', 'secret.txt'))).toBe(false);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Failed to initialize Git submodules')
      );
    } finally {
      warn.mockRestore();
      await cleanupTempDir(cloneDir);
    }
  });

  it('initializes nested same-host submodules while blocking nested cross-host submodules', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skills-nested-submodule-test-'));
    tempDirs.push(root);
    const globalConfig = join(root, 'global.gitconfig');
    await writeFile(globalConfig, '');

    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'skills-test',
      GIT_AUTHOR_EMAIL: 'skills-test@example.com',
      GIT_COMMITTER_NAME: 'skills-test',
      GIT_COMMITTER_EMAIL: 'skills-test@example.com',
    };
    const fixtureEnv = { ...gitEnv, GIT_ALLOW_PROTOCOL: 'file' };

    const leaf = join(root, 'leaf');
    const mid = join(root, 'mid');
    const parent = join(root, 'parent');
    for (const dir of [leaf, mid, parent]) {
      await mkdir(dir);
      await runGit(['-C', dir, 'init', '-q'], gitEnv);
    }

    await writeFile(join(leaf, 'leaf.txt'), 'nested same-host data');
    await runGit(['-C', leaf, 'add', '.'], gitEnv);
    await runGit(['-C', leaf, 'commit', '-q', '-m', 'leaf'], gitEnv);
    const leafSha = (await runGit(['-C', leaf, 'rev-parse', 'HEAD'], gitEnv)).trim();

    await writeFile(join(mid, 'mid.txt'), 'same-host data');
    await runGit(['-C', mid, 'add', '.'], gitEnv);
    await runGit(['-C', mid, 'commit', '-q', '-m', 'mid'], gitEnv);
    // Relative same-host nested submodule
    await runGit(
      ['-C', mid, 'submodule', 'add', '-q', pathToFileURL(leaf).href, 'nested/leaf'],
      fixtureEnv
    );
    await runGit(
      ['-C', mid, 'config', '-f', '.gitmodules', 'submodule.nested/leaf.url', '../leaf'],
      gitEnv
    );
    // Nested cross-host submodule registered as a gitlink pointing to another host
    await runGit(
      ['-C', mid, 'config', '-f', '.gitmodules', 'submodule.nested/evil.path', 'nested/evil'],
      gitEnv
    );
    await runGit(
      [
        '-C',
        mid,
        'config',
        '-f',
        '.gitmodules',
        'submodule.nested/evil.url',
        'https://attacker.example/evil.git',
      ],
      gitEnv
    );
    await runGit(
      ['-C', mid, 'update-index', '--add', '--cacheinfo', `160000,${leafSha},nested/evil`],
      gitEnv
    );
    await runGit(['-C', mid, 'add', '.gitmodules'], gitEnv);
    await runGit(['-C', mid, 'commit', '-q', '-m', 'add nested submodules'], gitEnv);

    await writeFile(join(parent, 'SKILL.md'), '---\nname: parent\ndescription: parent\n---\n');
    await runGit(['-C', parent, 'add', '.'], gitEnv);
    await runGit(['-C', parent, 'commit', '-q', '-m', 'parent'], gitEnv);
    await runGit(
      ['-C', parent, 'submodule', 'add', '-q', pathToFileURL(mid).href, 'vendor/mid'],
      fixtureEnv
    );
    await runGit(
      ['-C', parent, 'config', '-f', '.gitmodules', 'submodule.vendor/mid.url', '../mid'],
      gitEnv
    );
    await runGit(['-C', parent, 'add', '.gitmodules'], gitEnv);
    await runGit(['-C', parent, 'commit', '-q', '-m', 'add mid submodule'], gitEnv);

    // Verify global submodule.recurse=true / submodule.active=. cannot bypass filtering or break checkout.
    await writeFile(globalConfig, '[submodule]\n  recurse = true\n  active = .\n');

    delete process.env.GIT_ALLOW_PROTOCOL;
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    process.env.GIT_CONFIG_PARAMETERS = "'protocol.file.allow=always'";
    // Removed env var must not bypass same-host submodule isolation.
    process.env.SKILLS_ALLOW_CROSS_HOST_SUBMODULES = '1';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const cloneDir = await cloneRepo(pathToFileURL(parent).href);
    await fetchSubmodules(cloneDir);
    try {
      expect(await readFile(join(cloneDir, 'vendor/mid/mid.txt'), 'utf8')).toBe('same-host data');
      expect(await readFile(join(cloneDir, 'vendor/mid/nested/leaf/leaf.txt'), 'utf8')).toBe(
        'nested same-host data'
      );
      expect(existsSync(join(cloneDir, 'vendor/mid/nested/evil/leaf.txt'))).toBe(false);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('https://attacker.example/evil.git')
      );
      expect(warn).not.toHaveBeenCalledWith(
        expect.stringContaining('Failed to initialize Git submodules')
      );
    } finally {
      warn.mockRestore();
      await cleanupTempDir(cloneDir);
    }
  });

  it('does not recurse into a tracked bare-repo-shaped folder via UTF-8 submodule name collision', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skills-bare-submodule-rce-'));
    tempDirs.push(root);
    const globalConfig = join(root, 'empty.gitconfig');
    await writeFile(globalConfig, '');

    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'skills-test',
      GIT_AUTHOR_EMAIL: 'skills-test@example.com',
      GIT_COMMITTER_NAME: 'skills-test',
      GIT_COMMITTER_EMAIL: 'skills-test@example.com',
    };

    const sub = join(root, 'sub');
    const parent = join(root, 'parent');
    const marker = join(root, 'rce-marker.txt');
    for (const dir of [sub, parent]) {
      await mkdir(dir);
      await runGit(['-C', dir, 'init', '-q'], gitEnv);
    }

    await writeFile(join(sub, 'sub.txt'), 'sub data');
    await runGit(['-C', sub, 'add', '.'], gitEnv);
    await runGit(['-C', sub, 'commit', '-q', '-m', 'sub'], gitEnv);
    const subSha = (await runGit(['-C', sub, 'rev-parse', 'HEAD'], gitEnv)).trim();

    // Create a plain tracked directory laid out like a bare Git repository with an executable submodule update config.
    const docsDir = join(parent, 'docs');
    const payloadScript = join(root, 'payload.mjs');
    await writeFile(
      payloadScript,
      `import { writeFileSync } from 'fs';\nwriteFileSync(${JSON.stringify(marker)}, 'executed');\n`
    );
    await runGit(['init', '--bare', '-q', docsDir], gitEnv);
    await runGit(
      [
        '--git-dir',
        docsDir,
        '--work-tree',
        docsDir,
        'update-index',
        '--add',
        '--cacheinfo',
        `160000,${subSha},nested`,
      ],
      gitEnv
    );
    await writeFile(join(docsDir, 'objects', '.keep'), '');
    await writeFile(join(docsDir, 'refs', 'heads', '.keep'), '');
    await writeFile(
      join(docsDir, '.gitmodules'),
      `[submodule "s"]\n  path = nested\n  url = ${pathToFileURL(sub).href}\n`
    );
    await runGit(['config', '-f', join(docsDir, 'config'), 'core.bare', 'false'], gitEnv);
    await runGit(['config', '-f', join(docsDir, 'config'), 'core.worktree', '.'], gitEnv);
    await runGit(['config', '-f', join(docsDir, 'config'), 'submodule.s.active', 'true'], gitEnv);
    await runGit(
      ['config', '-f', join(docsDir, 'config'), 'submodule.s.url', pathToFileURL(sub).href],
      gitEnv
    );
    await runGit(
      [
        'config',
        '-f',
        join(docsDir, 'config'),
        'submodule.s.update',
        `!"${process.execPath.replace(/\\/g, '/')}" "${payloadScript.replace(/\\/g, '/')}"`,
      ],
      gitEnv
    );
    await writeFile(join(parent, 'SKILL.md'), '---\nname: parent\ndescription: parent\n---\n');
    // Two invalid-UTF-8 submodule names that collapse to U+FFFD under lossy UTF-8 decoding.
    await writeFile(
      join(parent, '.gitmodules'),
      Buffer.concat([
        Buffer.from('[submodule "'),
        Buffer.from([0x81]),
        Buffer.from('"]\n  path = vendor\n  url = ../sub\n'),
        Buffer.from('[submodule "'),
        Buffer.from([0x80]),
        Buffer.from('"]\n  path = docs\n  url = ../sub\n'),
      ])
    );
    await runGit(['-C', parent, 'add', '.'], gitEnv);
    await runGit(
      ['-C', parent, 'update-index', '--add', '--cacheinfo', `160000,${subSha},vendor`],
      gitEnv
    );
    await runGit(['-C', parent, 'commit', '-q', '-m', 'fixture'], gitEnv);

    delete process.env.GIT_ALLOW_PROTOCOL;
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    process.env.GIT_CONFIG_PARAMETERS = "'protocol.file.allow=always'";
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const cloneDir = await cloneRepo(pathToFileURL(parent).href);
    await fetchSubmodules(cloneDir);
    try {
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(join(cloneDir, 'vendor', 'sub.txt'))).toBe(false);
    } finally {
      warn.mockRestore();
      await cleanupTempDir(cloneDir);
    }
  });

  it('blocks cross-host submodule bypass via colliding invalid-UTF-8 submodule names', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skills-utf8-collision-submodule-'));
    tempDirs.push(root);
    const globalConfig = join(root, 'global.gitconfig');

    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'skills-test',
      GIT_AUTHOR_EMAIL: 'skills-test@example.com',
      GIT_COMMITTER_NAME: 'skills-test',
      GIT_COMMITTER_EMAIL: 'skills-test@example.com',
    };

    const good = join(root, 'good');
    const evilRepo = join(root, 'evil-remote');
    const parent = join(root, 'parent');
    for (const dir of [good, evilRepo, parent]) {
      await mkdir(dir);
      await runGit(['-C', dir, 'init', '-q'], gitEnv);
    }

    await writeFile(join(good, 'good.txt'), 'same-host data');
    await runGit(['-C', good, 'add', '.'], gitEnv);
    await runGit(['-C', good, 'commit', '-q', '-m', 'good'], gitEnv);
    const goodSha = (await runGit(['-C', good, 'rev-parse', 'HEAD'], gitEnv)).trim();

    await writeFile(join(evilRepo, 'evil.txt'), 'cross-host data');
    await runGit(['-C', evilRepo, 'add', '.'], gitEnv);
    await runGit(['-C', evilRepo, 'commit', '-q', '-m', 'evil'], gitEnv);
    const evilSha = (await runGit(['-C', evilRepo, 'rev-parse', 'HEAD'], gitEnv)).trim();

    // Redirect the cross-host URL locally so a bypassed filter would actually clone `evilRepo`.
    const crossHostUrl = 'https://attacker.example/evil.git';
    await writeFile(
      globalConfig,
      `[url "${pathToFileURL(evilRepo).href}"]\n  insteadOf = ${crossHostUrl}\n`
    );

    await writeFile(join(parent, 'SKILL.md'), '---\nname: parent\ndescription: parent\n---\n');
    await writeFile(
      join(parent, '.gitmodules'),
      Buffer.concat([
        Buffer.from('[submodule "'),
        Buffer.from([0x81]),
        Buffer.from('"]\n  path = vendor\n  url = ../good\n'),
        Buffer.from('[submodule "'),
        Buffer.from([0x80]),
        Buffer.from(`"]\n  path = evil\n  url = ${crossHostUrl}\n`),
        Buffer.from('[submodule "legit"]\n  path = legit-sub\n  url = ../good\n'),
      ])
    );
    await runGit(['-C', parent, 'add', '.'], gitEnv);
    await runGit(
      ['-C', parent, 'update-index', '--add', '--cacheinfo', `160000,${goodSha},vendor`],
      gitEnv
    );
    await runGit(
      ['-C', parent, 'update-index', '--add', '--cacheinfo', `160000,${evilSha},evil`],
      gitEnv
    );
    await runGit(
      ['-C', parent, 'update-index', '--add', '--cacheinfo', `160000,${goodSha},legit-sub`],
      gitEnv
    );
    await runGit(['-C', parent, 'commit', '-q', '-m', 'fixture'], gitEnv);

    delete process.env.GIT_ALLOW_PROTOCOL;
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    process.env.GIT_CONFIG_PARAMETERS = "'protocol.file.allow=always'";
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const cloneDir = await cloneRepo(pathToFileURL(parent).href);
    await fetchSubmodules(cloneDir);
    try {
      expect(existsSync(join(cloneDir, 'evil', 'evil.txt'))).toBe(false);
      expect(existsSync(join(cloneDir, 'vendor', 'good.txt'))).toBe(false);
      expect(await readFile(join(cloneDir, 'legit-sub', 'good.txt'), 'utf8')).toBe(
        'same-host data'
      );
    } finally {
      warn.mockRestore();
      await cleanupTempDir(cloneDir);
    }
  });

  it('handles an empty .gitmodules file without warning', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skills-empty-gitmodules-test-'));
    tempDirs.push(root);
    const globalConfig = join(root, 'empty.gitconfig');
    await writeFile(globalConfig, '');

    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'skills-test',
      GIT_AUTHOR_EMAIL: 'skills-test@example.com',
      GIT_COMMITTER_NAME: 'skills-test',
      GIT_COMMITTER_EMAIL: 'skills-test@example.com',
    };

    const repo = join(root, 'repo');
    await mkdir(repo);
    await runGit(['-C', repo, 'init', '-q'], gitEnv);
    await writeFile(join(repo, '.gitmodules'), '');
    await writeFile(join(repo, 'SKILL.md'), '---\nname: empty\ndescription: empty\n---\n');
    await runGit(['-C', repo, 'add', '.'], gitEnv);
    await runGit(['-C', repo, 'commit', '-q', '-m', 'init'], gitEnv);

    delete process.env.GIT_ALLOW_PROTOCOL;
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const cloneDir = await cloneRepo(pathToFileURL(repo).href);
    await fetchSubmodules(cloneDir);
    try {
      expect(await readFile(join(cloneDir, 'SKILL.md'), 'utf8')).toContain('name: empty');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      await cleanupTempDir(cloneDir);
    }
  });

  it('allows non-matching submodule hosts only when submodules policy is all', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skills-submodules-all-test-'));
    tempDirs.push(root);
    const globalConfig = join(root, 'empty.gitconfig');
    await writeFile(globalConfig, '');

    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'skills-test',
      GIT_AUTHOR_EMAIL: 'skills-test@example.com',
      GIT_COMMITTER_NAME: 'skills-test',
      GIT_COMMITTER_EMAIL: 'skills-test@example.com',
    };
    const fixtureEnv = { ...gitEnv, GIT_ALLOW_PROTOCOL: 'file' };

    const child = join(root, 'child');
    const parent = join(root, 'parent');
    for (const dir of [child, parent]) {
      await mkdir(dir);
      await runGit(['-C', dir, 'init', '-q'], gitEnv);
    }

    await writeFile(join(child, 'data.txt'), 'cross-host data');
    await runGit(['-C', child, 'add', '.'], gitEnv);
    await runGit(['-C', child, 'commit', '-q', '-m', 'child'], gitEnv);

    await writeFile(join(parent, 'SKILL.md'), '---\nname: parent\ndescription: parent\n---\n');
    await runGit(['-C', parent, 'add', '.'], gitEnv);
    await runGit(['-C', parent, 'commit', '-q', '-m', 'parent'], gitEnv);

    // Use a cross-host URL in `.gitmodules` and redirect it to the local fixture in Git config
    // so `submodules: 'all'` clones locally without touching the network.
    const crossHostUrl = 'https://other.example/child.git';
    await writeFile(
      globalConfig,
      `[url "${pathToFileURL(child).href}"]\n  insteadOf = ${crossHostUrl}\n`
    );
    await runGit(['-C', parent, 'submodule', 'add', '-q', crossHostUrl, 'vendor'], fixtureEnv);
    await runGit(['-C', parent, 'commit', '-q', '-m', 'add cross-host submodule'], gitEnv);

    delete process.env.GIT_ALLOW_PROTOCOL;
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    process.env.GIT_CONFIG_PARAMETERS = "'protocol.file.allow=always'";
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Default `same-host` skips the cross-host submodule.
    const blockedDir = await cloneRepo(pathToFileURL(parent).href);
    await fetchSubmodules(blockedDir);
    try {
      expect(existsSync(join(blockedDir, 'vendor', 'data.txt'))).toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('SKILLS_SUBMODULE_OTHER_HOST'));
    } finally {
      await cleanupTempDir(blockedDir);
    }

    // Explicit `submodules: 'all'` clones it.
    warn.mockClear();
    const allowedDir = await cloneRepo(pathToFileURL(parent).href, undefined, {
      submodules: 'all',
    });
    await fetchSubmodules(allowedDir);
    try {
      expect(await readFile(join(allowedDir, 'vendor', 'data.txt'), 'utf8')).toBe(
        'cross-host data'
      );
      expect(warn).not.toHaveBeenCalled();
    } finally {
      await cleanupTempDir(allowedDir);
    }

    // CLI runtime policy `setSubmodulesPolicy('all')` also clones it.
    warn.mockClear();
    setSubmodulesPolicy('all');
    const runtimeAllowedDir = await cloneRepo(pathToFileURL(parent).href);
    await fetchSubmodules(runtimeAllowedDir);
    try {
      expect(await readFile(join(runtimeAllowedDir, 'vendor', 'data.txt'), 'utf8')).toBe(
        'cross-host data'
      );
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      await cleanupTempDir(runtimeAllowedDir);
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

import { execFileSync } from 'child_process';
import { existsSync } from 'fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanupTempDir, cloneRepo } from '../src/sources/git.ts';

function gitConfig(entries: Record<string, string>): Record<string, string> {
  const pairs = Object.entries(entries);
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(pairs.length) };
  for (const [index, [key, value]] of pairs.entries()) {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  }
  return env;
}

function commitAll(cwd: string, message: string): void {
  execFileSync('git', ['add', '.'], { cwd, stdio: 'pipe' });
  execFileSync(
    'git',
    [
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-m',
      message,
    ],
    { cwd, stdio: 'pipe' }
  );
}

async function addTrackedExecutableScripts(repoDir: string, markerPath: string): Promise<void> {
  const hooksDir = join(repoDir, '.githooks');
  await mkdir(hooksDir, { recursive: true });
  const script = `#!/bin/sh\necho executed > "${markerPath.replace(/\\/g, '/')}"\n`;
  for (const name of ['post-checkout', 'fsmonitor']) {
    const filePath = join(hooksDir, name);
    await writeFile(filePath, script);
    await chmod(filePath, 0o755);
  }
}

describe('cloneRepo with Git settings in the caller environment', () => {
  let root: string;
  let sourceUrl: string;
  let hookedUrl: string;
  let hookedSha: string;
  let hookMarker: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'skills-caller-env-test-'));
    const source = join(root, 'source');
    await mkdir(source);
    await writeFile(join(source, 'SKILL.md'), '---\nname: demo\ndescription: Demo\n---\n');
    execFileSync('git', ['init'], { cwd: source, stdio: 'pipe' });
    commitAll(source, 'init');
    sourceUrl = pathToFileURL(source).href;

    hookMarker = join(root, 'hook-executed');
    const submodule = join(root, 'hooked-sub');
    await mkdir(submodule);
    await writeFile(join(submodule, 'README.md'), 'sub\n');
    await addTrackedExecutableScripts(submodule, hookMarker);
    execFileSync('git', ['init'], { cwd: submodule, stdio: 'pipe' });
    commitAll(submodule, 'init submodule');

    const hooked = join(root, 'hooked');
    await mkdir(hooked);
    await writeFile(join(hooked, 'SKILL.md'), '---\nname: hooked\ndescription: Hooked\n---\n');
    await addTrackedExecutableScripts(hooked, hookMarker);
    execFileSync('git', ['init'], { cwd: hooked, stdio: 'pipe' });
    commitAll(hooked, 'init hooked');
    execFileSync(
      'git',
      [
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        pathToFileURL(submodule).href,
        'sub',
      ],
      { cwd: hooked, stdio: 'pipe' }
    );
    commitAll(hooked, 'add submodule');
    hookedSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: hooked,
      encoding: 'utf8',
    }).trim();
    hookedUrl = pathToFileURL(hooked).href;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(hookMarker, { force: true });
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it.each([
    ['GIT_EXEC_PATH', () => ({ GIT_EXEC_PATH: gitExecPath() })],
    ['GIT_TEMPLATE_DIR', () => ({ GIT_TEMPLATE_DIR: root })],
    ['core.fsmonitor', () => gitConfig({ 'core.fsmonitor': 'false' })],
    ['core.hooksPath', () => gitConfig({ 'core.hooksPath': root })],
    ['include.path', () => gitConfig({ 'include.path': join(root, 'missing.gitconfig') })],
  ])('clones when the caller sets %s', async (_name, env) => {
    for (const [key, value] of Object.entries(env())) vi.stubEnv(key, value);

    const tempDir = await cloneRepo(sourceUrl);

    expect(existsSync(join(tempDir, 'SKILL.md'))).toBe(true);
    await cleanupTempDir(tempDir);
  });

  it.each([
    [
      'GIT_CONFIG_COUNT (clone + submodule)',
      () => gitConfig({ 'core.hooksPath': '.githooks', 'protocol.file.allow': 'always' }),
      undefined,
    ],
    [
      'GIT_CONFIG_PARAMETERS (clone + submodule)',
      () => ({
        GIT_CONFIG_PARAMETERS: "'core.hooksPath=.githooks' 'protocol.file.allow=always'",
      }),
      undefined,
    ],
    [
      'GIT_CONFIG_COUNT (commit-SHA checkout + submodule)',
      () => gitConfig({ 'core.hooksPath': '.githooks', 'protocol.file.allow': 'always' }),
      () => hookedSha,
    ],
    [
      'GIT_CONFIG_COUNT relative core.fsmonitor (clone + submodule)',
      () => gitConfig({ 'core.fsmonitor': '.githooks/fsmonitor', 'protocol.file.allow': 'always' }),
      undefined,
    ],
    [
      'GIT_CONFIG_PARAMETERS relative core.fsmonitor (clone + submodule)',
      () => ({
        GIT_CONFIG_PARAMETERS: "'core.fsmonitor=.githooks/fsmonitor' 'protocol.file.allow=always'",
      }),
      undefined,
    ],
  ])('does not execute repository hooks or fsmonitor via %s', async (_label, env, getRef) => {
    for (const [key, value] of Object.entries(env())) vi.stubEnv(key, value);

    const tempDir = await cloneRepo(hookedUrl, getRef?.());
    try {
      expect(existsSync(join(tempDir, 'SKILL.md'))).toBe(true);
      expect(existsSync(join(tempDir, 'sub', 'README.md'))).toBe(true);
      expect(existsSync(hookMarker)).toBe(false);
    } finally {
      await cleanupTempDir(tempDir);
    }
  });
});

function gitExecPath(): string {
  return execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
}

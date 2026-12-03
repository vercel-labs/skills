import { execFileSync } from 'child_process';
import { existsSync } from 'fs';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanupTempDir, cloneRepo } from '../src/sources/git.ts';

function gitConfig(key: string, value: string): Record<string, string> {
  return { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: key, GIT_CONFIG_VALUE_0: value };
}

describe('cloneRepo with Git settings in the caller environment', () => {
  let root: string;
  let sourceUrl: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'skills-caller-env-test-'));
    const source = join(root, 'source');
    await mkdir(source);
    await writeFile(join(source, 'SKILL.md'), '---\nname: demo\ndescription: Demo\n---\n');
    for (const args of [
      ['init'],
      ['add', '.'],
      [
        ...['user.name=test', 'user.email=test@example.com', 'commit.gpgsign=false'].flatMap(
          (setting) => ['-c', setting]
        ),
        ...['commit', '-m', 'init'],
      ],
    ]) {
      execFileSync('git', args, { cwd: source, stdio: 'pipe' });
    }
    sourceUrl = pathToFileURL(source).href;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it.each([
    ['GIT_EXEC_PATH', () => ({ GIT_EXEC_PATH: gitExecPath() })],
    ['GIT_TEMPLATE_DIR', () => ({ GIT_TEMPLATE_DIR: root })],
    ['core.fsmonitor', () => gitConfig('core.fsmonitor', 'false')],
    ['core.hooksPath', () => gitConfig('core.hooksPath', root)],
    ['include.path', () => gitConfig('include.path', join(root, 'missing.gitconfig'))],
  ])('clones when the caller sets %s', async (_name, env) => {
    for (const [key, value] of Object.entries(env())) vi.stubEnv(key, value);

    const tempDir = await cloneRepo(sourceUrl);

    expect(existsSync(join(tempDir, 'SKILL.md'))).toBe(true);
    await cleanupTempDir(tempDir);
  });
});

function gitExecPath(): string {
  return execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
}

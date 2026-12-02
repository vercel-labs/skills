import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initSkill } from '../index.ts';
import { runCliOutput } from '../utils/test-utils.ts';
import { parseFrontmatter } from '../skills/frontmatter.ts';

describe('initSkill', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'skills-api-init-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  it('creates the exact CLI template at an absolute path without printing', async () => {
    const cliDir = join(root, 'cli');
    const apiDir = join(root, 'api');
    await mkdir(cliDir);
    await mkdir(apiDir);
    runCliOutput(['init', 'my skill # best'], cliDir);

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await initSkill('my skill # best', { cwd: relative(process.cwd(), apiDir) });

    expect(result.path).toBe(join(apiDir, 'my skill # best', 'SKILL.md'));
    expect(result.created).toBe(true);
    expect(Object.isFrozen(result)).toBe(true);
    expect(await readFile(result.path)).toEqual(
      await readFile(join(cliDir, 'my skill # best', 'SKILL.md'))
    );
    expect(log).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('uses the working directory name when no skill name is given', async () => {
    const result = await initSkill(undefined, { cwd: root });

    expect(result.path).toBe(join(root, 'SKILL.md'));
    const content = await readFile(result.path, 'utf8');
    expect(parseFrontmatter(content).data.name).toBe(basename(root));
  });

  it('returns the path of an existing skill without replacing its contents', async () => {
    const path = join(root, 'SKILL.md');
    await writeFile(path, 'My own skill instructions');

    await expect(initSkill(undefined, { cwd: root })).resolves.toEqual({ path, created: false });
    await expect(readFile(path, 'utf8')).resolves.toBe('My own skill instructions');
  });

  it.each(['../outside', '..', 'nested/../../outside'])(
    'refuses %s because it resolves outside cwd',
    async (name) => {
      const cwd = join(root, 'project');
      await mkdir(cwd);

      await expect(initSkill(name, { cwd })).rejects.toMatchObject({
        code: 'SKILLS_INIT_NAME_OUTSIDE_CWD',
      });
      await expect(readdir(root)).resolves.toEqual(['project']);
      await expect(readdir(cwd)).resolves.toEqual([]);
    }
  );

  it('refuses an absolute path', async () => {
    await expect(initSkill(join(root, 'abs'), { cwd: root })).rejects.toMatchObject({
      code: 'SKILLS_INIT_NAME_OUTSIDE_CWD',
    });
    await expect(readdir(root)).resolves.toEqual([]);
  });

  it('reports a filesystem failure as a diagnostic', async () => {
    await writeFile(join(root, 'blocked'), 'An ordinary file');

    await expect(initSkill('blocked', { cwd: root })).rejects.toMatchObject({
      code: 'SKILLS_INIT_FAILED',
    });
  });
});

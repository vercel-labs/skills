import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  addSkillToLock,
  dismissPrompt,
  getGitHubToken,
  getLastSelectedScope,
  getSkillLockPath,
  readSkillLock,
  saveSelectedAgents,
  saveSelectedScope,
} from './global.ts';

describe('getGitHubToken', () => {
  const originalGitHubToken = process.env.GITHUB_TOKEN;
  const originalGhToken = process.env.GH_TOKEN;

  beforeEach(() => {
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
  });

  afterEach(() => {
    if (originalGitHubToken === undefined) {
      delete process.env.GITHUB_TOKEN;
    } else {
      process.env.GITHUB_TOKEN = originalGitHubToken;
    }
    if (originalGhToken === undefined) {
      delete process.env.GH_TOKEN;
    } else {
      process.env.GH_TOKEN = originalGhToken;
    }
  });

  it('uses an explicitly supplied GH_TOKEN', () => {
    process.env.GH_TOKEN = 'gh-token';

    expect(getGitHubToken()).toBe('gh-token');
  });
});

describe('global skill lock', () => {
  const entry = { source: 'x/gamma', sourceType: 'github', sourceUrl: '', skillFolderHash: '' };
  let stateDir: string;
  let lockPath: string;

  beforeEach(async () => {
    stateDir = await mkdtemp(join(tmpdir(), 'skills-global-lock-'));
    vi.stubEnv('XDG_STATE_HOME', stateDir);
    lockPath = getSkillLockPath();
    await mkdir(join(stateDir, 'skills'), { recursive: true });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(stateDir, { recursive: true, force: true });
  });

  it('migrates a v2 lock and keeps its entries', async () => {
    await writeFile(
      lockPath,
      JSON.stringify({
        version: 2,
        skills: {
          alpha: {
            source: 'x/alpha',
            sourceType: 'github',
            sourceUrl: '',
            contentHash: 'content-sha',
            installedAt: '',
            updatedAt: '',
          },
        },
        dismissed: { findSkillsPrompt: true },
        lastSelectedAgents: ['cursor'],
      })
    );

    const lock = await readSkillLock();

    expect(lock.version).toBe(3);
    expect(lock.skills.alpha).toEqual({
      source: 'x/alpha',
      sourceType: 'github',
      sourceUrl: '',
      skillFolderHash: '',
      installedAt: '',
      updatedAt: '',
    });
    expect(lock.skills.alpha).not.toHaveProperty('contentHash');
    expect(lock.dismissed).toEqual({ findSkillsPrompt: true });
    expect(lock.lastSelectedAgents).toEqual(['cursor']);
  });

  it('skips preference writes on an invalid lock and warns', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const content = '{"version":3,"skills":{"alpha":';
    await writeFile(lockPath, content);

    await saveSelectedAgents(['cursor']);
    await dismissPrompt('findSkillsPrompt');

    expect(await readFile(lockPath, 'utf-8')).toBe(content);
    expect(warnSpy).toHaveBeenCalledTimes(2);
  });

  it('remembers the last selected install scope', async () => {
    expect(await getLastSelectedScope()).toBeUndefined();

    await saveSelectedScope('global');
    expect(await getLastSelectedScope()).toBe('global');

    await saveSelectedScope('project');
    expect(await getLastSelectedScope()).toBe('project');
  });

  it('ignores an invalid remembered install scope', async () => {
    await writeFile(
      lockPath,
      JSON.stringify({ version: 3, skills: {}, lastSelectedScope: 'sideways' })
    );

    expect(await getLastSelectedScope()).toBeUndefined();
  });

  it('rejects a lock whose skills field is an array instead of dropping new entries', async () => {
    const content = JSON.stringify({ version: 3, skills: [] });
    await writeFile(lockPath, content);

    await expect(addSkillToLock('gamma', entry)).rejects.toMatchObject({
      code: 'SKILLS_INVALID_GLOBAL_LOCK',
    });
    expect(await readFile(lockPath, 'utf-8')).toBe(content);
  });

  it('rejects a lock with a null entry instead of crashing', async () => {
    await writeFile(lockPath, JSON.stringify({ version: 2, skills: { alpha: null } }));

    await expect(readSkillLock()).rejects.toMatchObject({
      code: 'SKILLS_INVALID_GLOBAL_LOCK',
      message: expect.stringContaining('skill entry "alpha" is not an object'),
    });
  });

  it('keeps control characters from the lock out of the error message', async () => {
    await writeFile(
      lockPath,
      JSON.stringify({ version: 3, skills: { 'alpha\nnext line\u001b[31m': null } })
    );

    const error = await readSkillLock().catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'SKILLS_INVALID_GLOBAL_LOCK' });
    expect((error as Error).message).toContain('skill entry "alpha next line" is not an object');
  });

  it('keeps every entry when skills are added concurrently', async () => {
    const names = Array.from({ length: 8 }, (_, i) => `skill-${i}`);

    await Promise.all(names.map((name) => addSkillToLock(name, entry)));

    expect(Object.keys((await readSkillLock()).skills)).toEqual(names);
    expect(await readdir(join(stateDir, 'skills'))).toEqual(['.skill-lock.json']);
  });
});

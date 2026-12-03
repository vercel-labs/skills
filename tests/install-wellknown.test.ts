import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runInstallFromLock } from '../src/commands/install.ts';
import { wellKnownProvider, type WellKnownSkill } from '../src/sources/wellknown.ts';

function fixture(installName: string): WellKnownSkill {
  return {
    name: installName,
    installName,
    description: `${installName} description`,
    content: `---\nname: ${installName}\ndescription: d\n---\n# ${installName}\n`,
    sourceUrl: `https://example.com/${installName}/SKILL.md`,
    providerId: 'well-known',
    sourceIdentifier: 'example.com',
    files: new Map([
      ['SKILL.md', `---\nname: ${installName}\ndescription: d\n---\n# ${installName}\n`],
    ]),
    indexEntry: {
      name: installName,
      type: 'skill-md',
      description: 'd',
      url: `https://example.com/${installName}/SKILL.md`,
      digest: `sha256:${installName}`,
    } as WellKnownSkill['indexEntry'],
  };
}

describe('well-known install restore', () => {
  let cwd: string;
  let originalCwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'skills-wellknown-restore-'));
    originalCwd = process.cwd();
    process.chdir(cwd);
    process.exitCode = undefined;
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    process.exitCode = undefined;
    vi.restoreAllMocks();
    await rm(cwd, { recursive: true, force: true });
  });

  async function writeLock(...names: string[]): Promise<void> {
    await writeFile(
      join(cwd, 'skills-lock.json'),
      JSON.stringify({
        version: 2,
        skills: Object.fromEntries(
          names.map((name) => [
            name,
            {
              source: 'example.com',
              sourceUrl: 'https://example.com',
              sourceType: 'well-known',
              computedHash: 'old',
            },
          ])
        ),
      })
    );
  }

  it('restores published skills in one fetch and reports a missing one without exiting', async () => {
    await writeLock('alpha', 'removed-skill');
    const fetchAllSkills = vi
      .spyOn(wellKnownProvider, 'fetchAllSkills')
      .mockResolvedValue([fixture('alpha'), fixture('beta')]);

    await runInstallFromLock(['--no-frozen-lockfile', '--agent', 'universal']);

    expect(fetchAllSkills).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
    expect(existsSync(join(cwd, '.agents', 'skills', 'alpha', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(cwd, '.agents', 'skills', 'removed-skill'))).toBe(false);

    const installed = await readFile(join(cwd, '.agents', 'skills', 'alpha', 'SKILL.md'), 'utf-8');
    expect(installed).toContain('# alpha');

    const lock = JSON.parse(await readFile(join(cwd, 'skills-lock.json'), 'utf-8'));
    expect(lock.skills.alpha).toMatchObject({
      sourceType: 'well-known',
      computedHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      wellKnownDigest: 'sha256:alpha',
    });
    expect(lock.skills['removed-skill'].computedHash).toBe('old');
  });

  it('reports an unreachable well-known index without exiting', async () => {
    await writeLock('alpha');
    vi.spyOn(wellKnownProvider, 'fetchAllSkills').mockResolvedValue([]);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('not found', { status: 404 }));

    await runInstallFromLock(['--no-frozen-lockfile', '--agent', 'universal']);

    expect(process.exitCode).toBe(1);
    expect(existsSync(join(cwd, '.agents', 'skills', 'alpha'))).toBe(false);
  });
});

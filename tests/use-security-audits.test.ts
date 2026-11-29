import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

const { events, warnFlaggedAudits } = vi.hoisted(() => {
  const events: string[] = [];
  return { events, warnFlaggedAudits: vi.fn(async () => void events.push('audits')) };
});

vi.mock('../src/commands/add/pipeline.ts', async (importActual) => ({
  ...(await importActual<typeof import('../src/commands/add/pipeline.ts')>()),
  warnFlaggedAudits,
}));

vi.mock('../src/sources/git.ts', async (importActual) => ({
  ...(await importActual<typeof import('../src/sources/git.ts')>()),
  cloneRepo: vi.fn(),
  cleanupTempDir: vi.fn().mockResolvedValue(undefined),
}));

const { cloneRepo } = await import('../src/sources/git.ts');
const { runUse } = await import('../src/commands/use.ts');

describe('use with security audits', () => {
  let repo: string;

  beforeEach(() => {
    events.length = 0;
    vi.clearAllMocks();
    repo = mkdtempSync(join(tmpdir(), 'skills-use-audits-'));
    for (const name of ['alpha', 'beta']) {
      mkdirSync(join(repo, 'skills', name), { recursive: true });
      writeFileSync(
        join(repo, 'skills', name, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${name}\n---\n${name} body\n`
      );
    }
    vi.mocked(cloneRepo).mockResolvedValue(repo);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => {
      events.push('prompt');
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(repo, { recursive: true, force: true });
  });

  it('checks the selected skill against the audits before printing its prompt', async () => {
    await runUse(['acme/skills@beta']);

    expect(warnFlaggedAudits).toHaveBeenCalledWith([
      {
        parsed: expect.objectContaining({
          type: 'github',
          url: 'https://github.com/acme/skills.git',
        }),
        skills: [expect.objectContaining({ name: 'beta' })],
      },
    ]);
    expect(events).toEqual(['audits', 'prompt']);
  });
});

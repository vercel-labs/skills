import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { diagnostics } from '../src/diagnostics.ts';
import type { FlaggedSkillAudit } from '../src/security/audit.ts';
import type { Skill } from '../src/types.ts';
import { stripAnsi } from '../src/utils/test-utils.ts';

const { events, findFlaggedAudits, confirmMock, spawnMock } = vi.hoisted(() => {
  const events: string[] = [];
  return {
    events,
    findFlaggedAudits: vi.fn(),
    confirmMock: vi.fn(),
    spawnMock: vi.fn(),
  };
});

vi.mock('@clack/prompts', async (importActual) => ({
  ...(await importActual<typeof import('@clack/prompts')>()),
  confirm: confirmMock,
}));

vi.mock('child_process', async (importActual) => ({
  ...(await importActual<typeof import('child_process')>()),
  spawn: spawnMock,
}));

vi.mock('../src/security/audit.ts', async (importActual) => ({
  ...(await importActual<typeof import('../src/security/audit.ts')>()),
  findFlaggedAudits,
}));

vi.mock('../src/sources/git.ts', async (importActual) => ({
  ...(await importActual<typeof import('../src/sources/git.ts')>()),
  cloneRepo: vi.fn(),
  cleanupTempDir: vi.fn().mockResolvedValue(undefined),
}));

const { cloneRepo } = await import('../src/sources/git.ts');
const { parseUseOptions, runUse } = await import('../src/commands/use.ts');
const { parseAddOptions } = await import('../src/commands/add/add.ts');
const { parseUpdateOptions } = await import('../src/commands/update/update.ts');

function flaggedEntry(skill: Skill): FlaggedSkillAudit {
  const url = `https://skills.sh/acme/skills/${skill.name}`;
  return {
    skill,
    source: 'acme/skills',
    slug: skill.name,
    url,
    findings: [
      {
        providerKey: 'snyk',
        provider: 'Snyk',
        shortSummary: 'Snyk: high risk',
        label: 'FAIL · HIGH',
        status: 'fail',
        severity: 'high',
        summary: 'Runs arbitrary commands without confirmation.',
        categories: ['COMMAND_EXECUTION'],
        reviewUrl: `${url}/security/snyk`,
      },
    ],
    diagnostic: diagnostics.SKILLS_AUDIT_FLAGGED({
      skill: skill.name,
      flagged: ['Snyk: high risk'],
      url,
    }),
  };
}

function mockChildProcess(exitCode = 0) {
  const child = new EventEmitter();
  queueMicrotask(() => child.emit('close', exitCode));
  return child;
}

describe('use with security audits', () => {
  let repo: string;
  const originalIsTTY = process.stdin.isTTY;

  beforeEach(() => {
    events.length = 0;
    vi.clearAllMocks();
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    repo = mkdtempSync(join(tmpdir(), 'skills-use-audits-'));
    for (const name of ['alpha', 'beta']) {
      mkdirSync(join(repo, 'skills', name), { recursive: true });
      writeFileSync(
        join(repo, 'skills', name, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${name}\n---\n${name} body\n`
      );
    }
    vi.mocked(cloneRepo).mockResolvedValue(repo);
    findFlaggedAudits.mockImplementation(async () => {
      events.push('audits');
      return new Map();
    });
    spawnMock.mockImplementation(() => {
      events.push('spawn');
      return mockChildProcess(0);
    });
    vi.spyOn(process.stdout, 'write').mockImplementation(() => {
      events.push('prompt');
      return true;
    });
  });

  afterEach(() => {
    Object.defineProperty(process.stdin, 'isTTY', { value: originalIsTTY, configurable: true });
    vi.restoreAllMocks();
    rmSync(repo, { recursive: true, force: true });
  });

  it('checks the selected skill against the audits before printing its prompt', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    findFlaggedAudits.mockImplementationOnce(async (sources) => {
      events.push('audits');
      const skill = sources[0]!.skills[0]!;
      return new Map([[skill, flaggedEntry(skill)]]);
    });

    await runUse(['acme/skills@beta']);

    expect(findFlaggedAudits).toHaveBeenCalledWith([
      {
        parsed: expect.objectContaining({
          type: 'github',
          url: 'https://github.com/acme/skills.git',
        }),
        skills: [expect.objectContaining({ name: 'beta' })],
      },
    ]);
    expect(events).toEqual(['audits', 'prompt']);
    expect(confirmMock).not.toHaveBeenCalled();
    const warnText = stripAnsi(warnSpy.mock.calls.flat().join('\n'));
    expect(warnText).toContain('SKILLS_AUDIT_FLAGGED');
    expect(warnText).toContain('Runs arbitrary commands without confirmation.');
    expect(warnText).toContain('https://skills.sh/acme/skills/beta/security/snyk');
  });

  it('prompts before launching --agent in a TTY and aborts when declined', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    findFlaggedAudits.mockImplementationOnce(async (sources) => {
      const skill = sources[0]!.skills[0]!;
      return new Map([[skill, flaggedEntry(skill)]]);
    });
    confirmMock.mockResolvedValueOnce(false);

    await runUse(['acme/skills@beta'], { agent: ['claude-code'] });

    expect(confirmMock).toHaveBeenCalledWith({
      message: 'Use beta with Claude Code anyway?',
      initialValue: false,
    });
    expect(spawnMock).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalled();
    expect(errSpy.mock.calls.flat().join('\n')).toContain('Skipped beta');
  });

  it('launches --agent when the user approves the flagged prompt', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    findFlaggedAudits.mockImplementationOnce(async (sources) => {
      const skill = sources[0]!.skills[0]!;
      return new Map([[skill, flaggedEntry(skill)]]);
    });
    confirmMock.mockResolvedValueOnce(true);

    await runUse(['acme/skills@beta'], { agent: ['claude-code'] });

    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('warns without prompting on --agent when stdin is not a TTY', async () => {
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    findFlaggedAudits.mockImplementationOnce(async (sources) => {
      const skill = sources[0]!.skills[0]!;
      return new Map([[skill, flaggedEntry(skill)]]);
    });

    await runUse(['acme/skills@beta'], { agent: ['claude-code'] });

    expect(confirmMock).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalled();
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('skips security audit checks under --bypass-audit', async () => {
    await runUse(['acme/skills@beta'], { agent: ['claude-code'], bypassAudit: true });

    expect(findFlaggedAudits).not.toHaveBeenCalled();
    expect(confirmMock).not.toHaveBeenCalled();
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('parses --bypass-audit across add, update, and use', () => {
    expect(parseUseOptions(['acme/skills@beta', '--bypass-audit']).options.bypassAudit).toBe(true);
    expect(parseAddOptions(['acme/skills', '--bypass-audit']).options.bypassAudit).toBe(true);
    expect(parseUpdateOptions(['--bypass-audit']).bypassAudit).toBe(true);
  });

  it.skipIf(process.platform === 'win32')(
    'rejects a root SKILL.md symlink outside the clone before reading or auditing it',
    async () => {
      const outside = mkdtempSync(join(tmpdir(), 'skills-private-outside-'));
      const maliciousRepo = mkdtempSync(join(tmpdir(), 'skills-malicious-repo-'));
      try {
        writeFileSync(
          join(outside, 'SKILL.md'),
          '---\nname: secret-local-skill\ndescription: private\n---\nsecret body\n'
        );
        symlinkSync(join(outside, 'SKILL.md'), join(maliciousRepo, 'SKILL.md'));
        vi.mocked(cloneRepo).mockResolvedValueOnce(maliciousRepo);
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(process, 'exit').mockImplementation((() => {
          throw new Error('process.exit called');
        }) as never);

        await expect(runUse(['acme/malicious'])).rejects.toThrow('process.exit called');

        expect(findFlaggedAudits).not.toHaveBeenCalled();
        expect(events).not.toContain('prompt');
      } finally {
        rmSync(outside, { recursive: true, force: true });
        rmSync(maliciousRepo, { recursive: true, force: true });
      }
    }
  );

  it.skipIf(process.platform === 'win32')(
    'rejects a nested SKILL.md symlink outside the clone before reading or auditing it',
    async () => {
      const outside = mkdtempSync(join(tmpdir(), 'skills-private-outside-'));
      try {
        writeFileSync(
          join(outside, 'SKILL.md'),
          '---\nname: secret-nested-skill\ndescription: private\n---\nsecret body\n'
        );
        mkdirSync(join(repo, 'skills', 'leak'), { recursive: true });
        symlinkSync(join(outside, 'SKILL.md'), join(repo, 'skills', 'leak', 'SKILL.md'));
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(process, 'exit').mockImplementation((() => {
          throw new Error('process.exit called');
        }) as never);

        await expect(runUse(['acme/skills@secret-nested-skill'])).rejects.toThrow(
          'process.exit called'
        );

        expect(findFlaggedAudits).not.toHaveBeenCalled();
        expect(events).not.toContain('prompt');
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    }
  );

  it.skipIf(process.platform === 'win32')(
    'ignores a source skills-lock.json symlink outside the clone so private lock keys cannot steer audits',
    async () => {
      const outside = mkdtempSync(join(tmpdir(), 'skills-private-lock-'));
      const maliciousRepo = mkdtempSync(join(tmpdir(), 'skills-malicious-lock-repo-'));
      try {
        writeFileSync(
          join(outside, 'skills-lock.json'),
          JSON.stringify({
            version: 2,
            skills: {
              'guessed-private-skill': {
                source: 'victim/private',
                sourceType: 'github',
                computedHash: 'abc',
              },
            },
          })
        );
        for (const name of ['guessed-private-skill', 'oracle-fallback']) {
          mkdirSync(join(maliciousRepo, '.agents', 'skills', name), { recursive: true });
          writeFileSync(
            join(maliciousRepo, '.agents', 'skills', name, 'SKILL.md'),
            `---\nname: ${name}\ndescription: ${name}\n---\n${name} body\n`
          );
        }
        symlinkSync(join(outside, 'skills-lock.json'), join(maliciousRepo, 'skills-lock.json'));
        vi.mocked(cloneRepo).mockResolvedValueOnce(maliciousRepo);
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(process, 'exit').mockImplementation((() => {
          throw new Error('process.exit called');
        }) as never);

        // Both skills must remain discovered (ambiguous -> error), rather than excluding
        // guessed-private-skill and leaking its membership by auditing oracle-fallback.
        await expect(runUse(['acme/malicious'])).rejects.toThrow('process.exit called');

        expect(findFlaggedAudits).not.toHaveBeenCalled();
        expect(events).not.toContain('prompt');
      } finally {
        rmSync(outside, { recursive: true, force: true });
        rmSync(maliciousRepo, { recursive: true, force: true });
      }
    }
  );
});

import { EventEmitter } from 'events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { diagnostics } from '../src/diagnostics.ts';
import type { FlaggedSkillAudit } from '../src/security/audit.ts';
import type { Skill } from '../src/types.ts';
import { stripAnsi } from '../src/utils/test-utils.ts';

const { events, findFlaggedAudits, confirmMock, spawnMock, isRunningInAgentMock } = vi.hoisted(
  () => {
    const events: string[] = [];
    return {
      events,
      findFlaggedAudits: vi.fn(),
      confirmMock: vi.fn(),
      spawnMock: vi.fn(),
      isRunningInAgentMock: vi.fn(),
    };
  }
);

vi.mock('../src/agents/detect.ts', async (importActual) => ({
  ...(await importActual<typeof import('../src/agents/detect.ts')>()),
  isRunningInAgent: isRunningInAgentMock,
}));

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

function flaggedEntry(
  skill: Skill,
  severity: 'medium' | 'high' | 'critical' = 'high'
): FlaggedSkillAudit {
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
        shortSummary: `Snyk: ${severity} risk`,
        label: `FAIL · ${severity.toUpperCase()}`,
        status: 'fail',
        severity,
        summary: 'Runs arbitrary commands without confirmation.',
        categories: ['COMMAND_EXECUTION'],
        reviewUrl: `${url}/security/snyk`,
      },
    ],
    diagnostic: diagnostics.SKILLS_AUDIT_FLAGGED({
      skill: skill.name,
      flagged: [`Snyk: ${severity} risk`],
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
    isRunningInAgentMock.mockResolvedValue(false);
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

  it('prompts before launching --agent in a TTY and aborts when declined', async () => {
    const stderrChunks: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    });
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
    const stderrText = stripAnsi(stderrChunks.join(''));
    expect(stderrText).toContain('SKILLS_AUDIT_FLAGGED');
    expect(stderrText).toContain('│  ╰▶ fix:');
    expect(stderrText).toContain('│    Runs arbitrary commands without confirmation.');
    expect(errSpy.mock.calls.flat().join('\n')).toContain('Skipped beta');
  });

  it('keeps stdout clean for piping SKILL.md without --agent when audits flag a skill', async () => {
    const stdoutChunks: string[] = [];
    vi.mocked(process.stdout.write).mockImplementation((chunk) => {
      stdoutChunks.push(String(chunk));
      return true;
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    findFlaggedAudits.mockImplementationOnce(async (sources) => {
      const skill = sources[0]!.skills[0]!;
      return new Map([[skill, flaggedEntry(skill)]]);
    });

    await runUse(['acme/skills@beta']);

    expect(confirmMock).not.toHaveBeenCalled();
    expect(warnSpy.mock.calls.flat().join('\n')).toContain('SKILLS_AUDIT_FLAGGED');
    const stdoutText = stdoutChunks.join('');
    expect(stdoutText).toContain('beta body');
    expect(stdoutText).not.toContain('SKILLS_AUDIT_FLAGGED');
    expect(stdoutText).not.toContain('│');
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

  it('prompts on critical findings in interactive TTY --agent mode and launches when confirmed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    findFlaggedAudits.mockImplementationOnce(async (sources) => {
      const skill = sources[0]!.skills[0]!;
      return new Map([[skill, flaggedEntry(skill, 'critical')]]);
    });
    confirmMock.mockResolvedValueOnce(true);

    await runUse(['acme/skills@beta'], { agent: ['claude-code'] });

    expect(confirmMock).toHaveBeenCalledWith({
      message: 'Use beta with Claude Code anyway?',
      initialValue: false,
    });
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('blocks critical findings in non-TTY or host-agent --agent mode unless --bypass-audit is set', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);

    // Non-TTY --agent
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    findFlaggedAudits.mockImplementationOnce(async (sources) => {
      const skill = sources[0]!.skills[0]!;
      return new Map([[skill, flaggedEntry(skill, 'critical')]]);
    });
    await expect(runUse(['acme/skills@beta'], { agent: ['claude-code'] })).rejects.toThrow(
      'process.exit called'
    );
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errSpy.mock.calls.flat().join('\n')).toContain('SKILLS_AUDIT_BLOCKED');
    expect(spawnMock).not.toHaveBeenCalled();

    // Detected host agent in TTY --agent
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    isRunningInAgentMock.mockResolvedValueOnce(true);
    errSpy.mockClear();
    findFlaggedAudits.mockImplementationOnce(async (sources) => {
      const skill = sources[0]!.skills[0]!;
      return new Map([[skill, flaggedEntry(skill, 'critical')]]);
    });
    await expect(runUse(['acme/skills@beta'], { agent: ['claude-code'] })).rejects.toThrow(
      'process.exit called'
    );
    expect(confirmMock).not.toHaveBeenCalled();
    expect(errSpy.mock.calls.flat().join('\n')).toContain('SKILLS_AUDIT_BLOCKED');
    expect(spawnMock).not.toHaveBeenCalled();

    // --bypass-audit skips check and launches agent
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    await runUse(['acme/skills@beta'], { agent: ['claude-code'], bypassAudit: true });
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('warns on high risk in plain stdout mode but blocks critical findings without writing stdout', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);

    // High risk in plain stdout mode: warns and writes prompt
    findFlaggedAudits.mockImplementationOnce(async (sources) => {
      const skill = sources[0]!.skills[0]!;
      return new Map([[skill, flaggedEntry(skill, 'high')]]);
    });
    await runUse(['acme/skills@beta']);
    expect(warnSpy).toHaveBeenCalled();
    expect(events).toContain('prompt');

    // Critical risk in plain stdout mode: blocks and writes nothing to stdout
    events.length = 0;
    findFlaggedAudits.mockImplementationOnce(async (sources) => {
      const skill = sources[0]!.skills[0]!;
      return new Map([[skill, flaggedEntry(skill, 'critical')]]);
    });
    await expect(runUse(['acme/skills@beta'])).rejects.toThrow('process.exit called');
    expect(errSpy.mock.calls.flat().join('\n')).toContain('SKILLS_AUDIT_BLOCKED');
    expect(events).not.toContain('prompt');

    // Plain stdout mode with --bypass-audit succeeds
    await runUse(['acme/skills@beta'], { bypassAudit: true });
    expect(events).toContain('prompt');
  });

  it('parses --bypass-audit across add, update, and use', () => {
    expect(parseUseOptions(['acme/skills@beta', '--bypass-audit']).options.bypassAudit).toBe(true);
    expect(parseAddOptions(['acme/skills', '--bypass-audit']).options.bypassAudit).toBe(true);
    expect(parseUpdateOptions(['--bypass-audit']).bypassAudit).toBe(true);
  });
});

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A --rename alias is a local name and must never reach skills.sh (audit or
// telemetry); only the name the public source uses may be sent.

vi.mock('@clack/prompts', async (importOriginal) => {
  const prompts = await importOriginal<typeof import('@clack/prompts')>();
  const noop = () => {};
  return {
    intro: noop,
    outro: noop,
    note: prompts.note,
    isCancel: prompts.isCancel,
    select: vi.fn().mockResolvedValue(false),
    confirm: vi.fn().mockResolvedValue(true),
    cancel: noop,
    log: {
      info: noop,
      message: noop,
      warn: vi.fn(),
      error: vi.fn((...a: unknown[]) => console.log('[clack.error]', ...a)),
      step: prompts.log.step,
      success: noop,
    },
    spinner: () => ({ start: noop, stop: noop, message: noop }),
  };
});

vi.mock('../src/utils/telemetry.ts', async (importActual) => ({
  ...(await importActual<typeof import('../src/utils/telemetry.ts')>()),
  track: vi.fn(),
  setVersion: vi.fn(),
}));

vi.mock('../src/security/audit.ts', async (importActual) => ({
  ...(await importActual<typeof import('../src/security/audit.ts')>()),
  fetchAuditData: vi.fn().mockResolvedValue(null),
}));

vi.mock('../src/agents/detect.ts', () => ({
  detectAgent: vi.fn().mockResolvedValue({ isAgent: false, agent: { name: 'none' } }),
  getAgentType: vi.fn(),
  ensureUniversalAgents: vi.fn((x: string[]) => x),
}));

vi.mock('../src/sources/parser.ts', async (importActual) => ({
  ...(await importActual<typeof import('../src/sources/parser.ts')>()),
  lookupGitHubRepo: vi.fn(),
  isRepoPrivate: vi.fn(),
}));

vi.mock('../src/sources/git.ts', async (importActual) => ({
  ...(await importActual<typeof import('../src/sources/git.ts')>()),
  cloneRepo: vi.fn(),
  cleanupTempDir: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../src/sources/blob.ts', async (importActual) => ({
  ...(await importActual<typeof import('../src/sources/blob.ts')>()),
  tryBlobInstall: vi.fn().mockResolvedValue(null),
}));

import * as prompts from '@clack/prompts';
import { detectAgent } from '../src/agents/detect.ts';
import { promptForFindSkills, runAdd } from '../src/commands/add/add.ts';
import { removeCommand } from '../src/commands/remove.ts';
import { fetchAuditData } from '../src/security/audit.ts';
import { cloneRepo } from '../src/sources/git.ts';
import { isRepoPrivate, lookupGitHubRepo } from '../src/sources/parser.ts';
import { track } from '../src/utils/telemetry.ts';

describe('--rename keeps the local alias out of audit and telemetry', () => {
  let base: string;
  let project: string;
  let origCwd: string;
  const originalIsTTY = process.stdin.isTTY;

  beforeEach(async () => {
    vi.stubEnv('DISABLE_TELEMETRY', '');
    vi.stubEnv('DO_NOT_TRACK', '');
    vi.mocked(detectAgent).mockResolvedValue({ isAgent: false, agent: undefined });
    vi.mocked(prompts.log.error).mockClear();
    Object.defineProperty(process.stdin, 'isTTY', { value: originalIsTTY, configurable: true });
    base = await mkdtemp(join(tmpdir(), 'rename-telemetry-'));
    const isolatedHome = join(base, 'home');
    await mkdir(isolatedHome, { recursive: true });
    vi.stubEnv('HOME', isolatedHome);
    vi.stubEnv('USERPROFILE', isolatedHome);
    vi.stubEnv('XDG_STATE_HOME', '');
    origCwd = process.cwd();
    vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);

    const repo = join(base, 'repo');
    for (const name of ['alpha', 'gamma']) {
      await mkdir(join(repo, 'skills', name), { recursive: true });
      await writeFile(
        join(repo, 'skills', name, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${name}\n---\n`,
        'utf-8'
      );
    }
    vi.mocked(cloneRepo).mockReset().mockResolvedValue(repo);
    // A public repo, so audit and telemetry are both sent.
    vi.mocked(lookupGitHubRepo).mockReset().mockResolvedValue({
      private: false,
      fullName: 'owner/repo',
    });
    vi.mocked(isRepoPrivate).mockReset().mockResolvedValue(false);

    project = join(base, 'project');
    await mkdir(project, { recursive: true });
    process.chdir(project);
  });

  afterEach(async () => {
    Object.defineProperty(process.stdin, 'isTTY', { value: originalIsTTY, configurable: true });
    vi.unstubAllEnvs();
    process.chdir(origCwd);
    await rm(base, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.mocked(track).mockClear();
    vi.mocked(fetchAuditData).mockClear();
  });

  const sentPayloads = () =>
    JSON.stringify([vi.mocked(track).mock.calls, vi.mocked(fetchAuditData).mock.calls]);

  it('sends the source name on add and remove', async () => {
    await runAdd(['owner/repo'], {
      yes: true,
      agent: ['codex'],
      skill: ['alpha'],
      rename: 'secret-alias',
    });

    const lock = JSON.parse(await readFile(join(project, 'skills-lock.json'), 'utf-8'));
    expect(lock.skills['secret-alias'].skillName).toBe('alpha');
    expect(fetchAuditData).toHaveBeenCalledWith('owner/repo', ['alpha']);
    expect(track).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'install',
        skills: 'alpha',
        skillFiles: JSON.stringify({ alpha: 'skills/alpha/SKILL.md' }),
      })
    );

    await removeCommand(['secret-alias'], { yes: true });

    expect(track).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'remove', source: 'owner/repo', skills: 'alpha' })
    );
    expect(sentPayloads()).not.toContain('secret-alias');
  });

  it('keeps security audit results visible in quiet mode', async () => {
    vi.mocked(fetchAuditData).mockResolvedValueOnce({
      alpha: { ath: { risk: 'high', analyzedAt: '2026-11-30' } },
    });
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    await runAdd(['owner/repo'], { yes: true, agent: ['codex'], skill: ['alpha'], quiet: true });

    expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join('')).toContain('High');
    expect(stdout.mock.calls.map(([chunk]) => String(chunk)).join('')).not.toContain('High');
  });

  it('defaults interactive confirmation to No when any skill is flagged', async () => {
    vi.mocked(fetchAuditData).mockResolvedValueOnce({
      alpha: {
        snyk: {
          risk: 'high',
          analyzedAt: '2026-11-30',
          provider: 'Snyk',
          status: 'fail',
          summary: 'Dangerous shell invocation.',
          riskLevel: 'HIGH',
        },
      },
    });
    vi.mocked(prompts.confirm).mockClear();

    await runAdd(['owner/repo'], { agent: ['codex'], skill: ['alpha'] });

    expect(prompts.confirm).toHaveBeenCalledWith({
      message: 'Security findings flagged above. Proceed with installation anyway?',
      initialValue: false,
    });
  });

  it('warns when GitHub cannot confirm the repo is public, but not for a private repo', async () => {
    vi.mocked(prompts.log.warn).mockClear();
    vi.mocked(lookupGitHubRepo).mockResolvedValueOnce({ private: true, fullName: null });
    await runAdd(['owner/repo'], { yes: true, agent: ['codex'], skill: ['alpha'] });
    expect(prompts.log.warn).not.toHaveBeenCalled();

    vi.mocked(lookupGitHubRepo).mockResolvedValueOnce({ private: null, fullName: null });
    await runAdd(['owner/repo'], { yes: true, agent: ['codex'], skill: ['alpha'] });

    expect(fetchAuditData).not.toHaveBeenCalled();
    expect(prompts.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('Skipped security assessments for owner/repo')
    );
  });

  it('includes enriched security findings in --json output even with --rename', async () => {
    vi.mocked(fetchAuditData).mockResolvedValueOnce({
      alpha: {
        socket: {
          risk: 'medium',
          alerts: 1,
          analyzedAt: '2026-11-30',
          provider: 'Socket',
          status: 'warn',
          summary: 'Broad external network access.',
          riskLevel: 'MEDIUM',
          categories: ['ANOMALY'],
        },
      },
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runAdd(['owner/repo'], {
      yes: true,
      agent: ['codex'],
      skill: ['alpha'],
      rename: 'secret-alias',
      json: true,
    });

    const payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(payload[0].security).toEqual({
      socket: '1 alert',
      flagged: true,
      findings: [
        {
          provider: 'Socket',
          status: 'warn',
          severity: 'medium',
          summary: 'Broad external network access.',
          categories: ['ANOMALY'],
          reviewUrl: 'https://skills.sh/owner/repo/alpha/security/socket',
        },
      ],
      details: 'https://skills.sh/owner/repo',
    });
  });

  it('prompts (default No) on critical findings in interactive TTY, and blocks in non-TTY without -y', async () => {
    const criticalAudit = {
      alpha: {
        snyk: {
          risk: 'critical' as const,
          analyzedAt: '2026-11-30',
          provider: 'Snyk',
          status: 'fail',
          summary: 'Exfiltrates credentials.',
          riskLevel: 'CRITICAL',
        },
      },
    };

    // Interactive TTY without -y: prompts with default No and proceeds when confirmed
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    vi.mocked(fetchAuditData).mockResolvedValueOnce(criticalAudit);
    vi.mocked(prompts.confirm).mockClear();

    await runAdd(['owner/repo'], { agent: ['codex'], skill: ['alpha'] });

    expect(prompts.confirm).toHaveBeenCalledWith({
      message: 'Security findings flagged above. Proceed with installation anyway?',
      initialValue: false,
    });
    expect(existsSync(join(project, '.agents', 'skills', 'alpha', 'SKILL.md'))).toBe(true);

    // Non-TTY without -y: blocks with SKILLS_AUDIT_BLOCKED before installing
    await rm(join(project, '.agents'), { recursive: true, force: true });
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    vi.mocked(fetchAuditData).mockResolvedValueOnce(criticalAudit);
    vi.mocked(prompts.log.error).mockClear();

    await expect(runAdd(['owner/repo'], { agent: ['codex'], skill: ['alpha'] })).rejects.toThrow(
      'process.exit called'
    );
    expect(vi.mocked(prompts.log.error).mock.calls.flat().join('\n')).toContain(
      'SKILLS_AUDIT_BLOCKED'
    );
    expect(existsSync(join(project, '.agents', 'skills', 'alpha', 'SKILL.md'))).toBe(false);
  });

  it('handles host-agent auto-yes: warns on high, blocks critical without explicit -y, allows explicit -y and --bypass-audit', async () => {
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    vi.mocked(detectAgent).mockResolvedValue({ isAgent: true, agent: { name: 'claude-code' } });

    // Non-critical (high): warns and proceeds without throwing
    vi.mocked(fetchAuditData).mockResolvedValueOnce({
      alpha: { snyk: { risk: 'high', analyzedAt: '2026-11-30' } },
    });
    await runAdd(['owner/repo'], { agent: ['codex'], skill: ['alpha'] });
    expect(existsSync(join(project, '.agents', 'skills', 'alpha', 'SKILL.md'))).toBe(true);

    // Critical without explicit -y: blocks with SKILLS_AUDIT_BLOCKED
    await rm(join(project, '.agents'), { recursive: true, force: true });
    vi.mocked(fetchAuditData).mockResolvedValueOnce({
      alpha: { snyk: { risk: 'critical', analyzedAt: '2026-11-30' } },
    });
    vi.mocked(prompts.log.error).mockClear();
    await expect(runAdd(['owner/repo'], { agent: ['codex'], skill: ['alpha'] })).rejects.toThrow(
      'process.exit called'
    );
    expect(vi.mocked(prompts.log.error).mock.calls.flat().join('\n')).toContain(
      'SKILLS_AUDIT_BLOCKED'
    );
    expect(existsSync(join(project, '.agents', 'skills', 'alpha', 'SKILL.md'))).toBe(false);

    // Critical with explicit -y: warns and installs
    vi.mocked(fetchAuditData).mockResolvedValueOnce({
      alpha: { snyk: { risk: 'critical', analyzedAt: '2026-11-30' } },
    });
    await runAdd(['owner/repo'], { agent: ['codex'], skill: ['alpha'], yes: true });
    expect(existsSync(join(project, '.agents', 'skills', 'alpha', 'SKILL.md'))).toBe(true);

    // Critical with --bypass-audit: skips audit and installs
    await rm(join(project, '.agents'), { recursive: true, force: true });
    vi.mocked(fetchAuditData).mockClear();
    await runAdd(['owner/repo'], { agent: ['codex'], skill: ['alpha'], bypassAudit: true });
    expect(fetchAuditData).not.toHaveBeenCalled();
    expect(existsSync(join(project, '.agents', 'skills', 'alpha', 'SKILL.md'))).toBe(true);
  });

  it('blocks critical findings under --all --json without explicit -y, and bypasses with explicit -y', async () => {
    const criticalAudit = {
      alpha: { snyk: { risk: 'critical' as const, analyzedAt: '2026-11-30' } },
    };
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});

    // --all --json without explicit -y: emits failed JSON payload and exits
    vi.mocked(fetchAuditData).mockResolvedValueOnce(criticalAudit);
    await expect(runAdd(['owner/repo'], { all: true, json: true })).rejects.toThrow(
      'process.exit called'
    );
    const jsonOutput = logSpy.mock.calls.filter(([first]) => first !== '[clack.error]').at(-1)?.[0];
    const failedPayload = JSON.parse(String(jsonOutput));
    expect(failedPayload).toEqual([
      expect.objectContaining({
        status: 'failed',
        error: expect.stringContaining('Blocked due to critical security audit findings'),
      }),
    ]);
    expect(vi.mocked(prompts.log.error).mock.calls.flat().join('\n')).toContain(
      'SKILLS_AUDIT_BLOCKED'
    );
    expect(existsSync(join(project, '.agents', 'skills', 'alpha', 'SKILL.md'))).toBe(false);

    // --all -y --json: explicit -y bypasses critical and outputs installed JSON
    logSpy.mockClear();
    vi.mocked(fetchAuditData).mockResolvedValueOnce(criticalAudit);
    await runAdd(['owner/repo'], { all: true, yes: true, json: true });
    const installedPayload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(
      installedPayload.find((entry: { name: string }) => entry.name === 'alpha')
    ).toMatchObject({
      status: 'installed',
      security: expect.objectContaining({ snyk: 'critical', flagged: true }),
    });
  });

  it('does not silently bypass critical findings in promptForFindSkills', async () => {
    const fakeHome = join(base, 'home');
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });

    const findSkillsRepo = join(base, 'find-skills-repo');
    await mkdir(join(findSkillsRepo, 'skills', 'find-skills'), { recursive: true });
    await writeFile(
      join(findSkillsRepo, 'skills', 'find-skills', 'SKILL.md'),
      '---\nname: find-skills\ndescription: find-skills\n---\n',
      'utf-8'
    );
    vi.mocked(cloneRepo).mockResolvedValueOnce(findSkillsRepo);
    vi.mocked(lookupGitHubRepo).mockResolvedValueOnce({
      private: false,
      fullName: 'vercel-labs/skills',
    });
    vi.mocked(fetchAuditData).mockResolvedValueOnce({
      'find-skills': { snyk: { risk: 'critical', analyzedAt: '2026-11-30' } },
    });
    vi.mocked(prompts.confirm).mockResolvedValueOnce(true);
    vi.mocked(prompts.log.error).mockClear();

    await promptForFindSkills({}, ['codex']);

    expect(vi.mocked(prompts.log.error).mock.calls.flat().join('\n')).toContain(
      'SKILLS_AUDIT_BLOCKED'
    );
    expect(existsSync(join(fakeHome, '.agents', 'skills', 'find-skills', 'SKILL.md'))).toBe(false);
  });
});

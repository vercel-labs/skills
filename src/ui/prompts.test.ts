import { select } from '@clack/prompts';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { diagnostics, formatError, warn, withWarnings } from '../diagnostics.ts';
import { reportFlaggedAudit, type FlaggedSkillAudit } from '../security/audit.ts';
import { stripAnsi } from '../utils/test-utils.ts';
import {
  configurePromptKeybindings,
  errorOutro,
  p,
  withClackWarnings,
  withQuietOutput,
} from './prompts.ts';

const options = [
  { value: 'project', label: 'Project' },
  { value: 'global', label: 'Global' },
];

describe('configurePromptKeybindings', () => {
  it.each([
    ['Ctrl+N', '\x0e', 'project', 'global'],
    ['Ctrl+P', '\x10', 'global', 'project'],
    ['down arrow', '\x1b[B', 'project', 'global'],
    ['up arrow', '\x1b[A', 'global', 'project'],
  ])('navigates Clack selects with %s', async (_label, key, initialValue, expected) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const cleanup = configurePromptKeybindings(input);
    try {
      const result = select({
        message: 'Installation scope',
        options,
        initialValue,
        input,
        output,
      });
      input.write(key);
      input.write('\r');
      await expect(result).resolves.toBe(expected);
    } finally {
      cleanup();
      expect(input.listenerCount('keypress')).toBe(0);
      input.destroy();
      output.destroy();
    }
  });
});

function captureStreams() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
  return {
    stdout: () => stripAnsi(stdout.join('')),
    stderr: () => stripAnsi(stderr.join('')),
  };
}

describe('clack nostics rendering', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('routes warn() and reportFlaggedAudit() into the Clack rail on stderr inside withClackWarnings', () => {
    const streams = captureStreams();
    const flaggedAudit: FlaggedSkillAudit = {
      skill: { name: 'agent-browser', description: 'Browser automation', path: '/skills/browser' },
      source: 'vercel-labs/agent-browser',
      slug: 'agent-browser',
      url: 'https://skills.sh/vercel-labs/agent-browser/agent-browser',
      findings: [
        {
          providerKey: 'snyk',
          provider: 'Snyk',
          shortSummary: 'Snyk: medium risk',
          label: 'WARN · MEDIUM',
          status: 'warn',
          severity: 'medium',
          summary: 'Risk: MEDIUM · 2 issues',
          categories: [],
          reviewUrl: 'https://skills.sh/vercel-labs/agent-browser/agent-browser/security/snyk',
        },
      ],
      diagnostic: diagnostics.SKILLS_AUDIT_FLAGGED({
        skill: 'agent-browser',
        flagged: ['Snyk: medium risk'],
        url: 'https://skills.sh/vercel-labs/agent-browser/agent-browser',
      }),
    };

    withClackWarnings(() => {
      reportFlaggedAudit(flaggedAudit);
      // Nested withWarnings(undefined, ...) still silences warnings.
      withWarnings(undefined, () => {
        warn(diagnostics.SKILLS_AUDIT_SKIPPED({ source: 'acme/repo' }));
      });
    });

    expect(streams.stdout()).toBe('');
    const lines = streams
      .stderr()
      .split('\n')
      .filter((line) => line.length > 0);
    expect(lines).toContainEqual(expect.stringMatching(/^▲ {2}\[SKILLS_AUDIT_FLAGGED\]/));
    expect(lines).toContainEqual(expect.stringMatching(/^│ {2}╰▶ fix: Review the findings/));
    expect(lines).toContainEqual(
      expect.stringMatching(/^│ {2}agent-browser · Snyk · WARN · MEDIUM/)
    );
    expect(lines).toContainEqual(expect.stringMatching(/^│ {4}Risk: MEDIUM · 2 issues/));
    expect(lines).not.toContainEqual(expect.stringContaining('SKILLS_AUDIT_SKIPPED'));
    // Every emitted line stays inside the Clack rail.
    for (const line of lines) {
      expect(line).toMatch(/^[▲│]/);
    }
  });

  it('indents multiline diagnostics under └  in errorOutro and p.outro', async () => {
    const streams = captureStreams();
    const diag = diagnostics.SKILLS_INVALID_AGENTS({
      invalid: ['claud'],
      valid: ['claude-code', 'codex'],
    });
    const formatted = formatError(diag);

    errorOutro(formatted);
    p.outro('Line one\nLine two');

    const stdoutLines = streams.stdout().split('\n');
    expect(stdoutLines).toContainEqual(
      expect.stringMatching(/^└ {2}\[SKILLS_INVALID_AGENTS\] Invalid agents: claud/)
    );
    expect(stdoutLines).toContainEqual('   ╰▶ fix: Did you mean claude-code?');
    expect(stdoutLines).toContainEqual('   Valid agents: claude-code, codex');
    expect(stdoutLines).toContainEqual('└  Line one');
    expect(stdoutLines).toContainEqual('   Line two');

    // Quiet mode writes raw message to stderr without Clack framing.
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await withQuietOutput(async () => {
      errorOutro(formatted);
    });
    expect(errSpy).toHaveBeenCalledWith(formatted);
  });
});

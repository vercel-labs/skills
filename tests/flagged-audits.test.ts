import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Diagnostic } from 'nostics';
import type { PartnerAudit } from '../src/utils/telemetry.ts';
import type { Skill } from '../src/types.ts';

const { fetchAuditData, isEnabled, lookupGitHubRepo } = vi.hoisted(() => ({
  fetchAuditData: vi.fn(),
  isEnabled: vi.fn(() => true),
  lookupGitHubRepo: vi.fn(),
}));

vi.mock('../src/utils/telemetry.ts', async (importActual) => ({
  ...(await importActual<typeof import('../src/utils/telemetry.ts')>()),
  fetchAuditData,
  isEnabled,
}));

vi.mock('../src/sources/parser.ts', async (importActual) => ({
  ...(await importActual<typeof import('../src/sources/parser.ts')>()),
  lookupGitHubRepo,
}));

const { warnFlaggedAudits } = await import('../src/commands/add/pipeline.ts');
const { formatError } = await import('../src/diagnostics.ts');
const { parseSource } = await import('../src/sources/parser.ts');
const { withWarnings } = await import('../src/diagnostics.ts');

const skill = (name: string, renamedFrom?: string): Skill => ({
  name,
  description: name,
  path: `/skills/${name}`,
  ...(renamedFrom && { renamedFrom }),
});
const audit = (risk: PartnerAudit['risk'], alerts?: number): PartnerAudit => ({
  risk,
  analyzedAt: '2026-11-01T00:00:00Z',
  ...(alerts !== undefined && { alerts }),
});

async function warningsFor(sources: Parameters<typeof warnFlaggedAudits>[0]) {
  const warnings: Diagnostic<unknown>[] = [];
  await withWarnings(
    (warning) => warnings.push(warning),
    () => warnFlaggedAudits(sources)
  );
  return warnings;
}

describe('warnFlaggedAudits', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isEnabled.mockReturnValue(true);
    lookupGitHubRepo.mockResolvedValue({ private: false, fullName: null });
  });

  it('warns about skills the audits flag, with a link to their audit page', async () => {
    fetchAuditData.mockResolvedValue({
      alpha: { ath: audit('high'), socket: audit('safe', 2), snyk: audit('low') },
      beta: { ath: audit('safe'), socket: audit('safe', 0), snyk: audit('low') },
      gamma: { snyk: audit('medium') },
    });

    const warnings = await warningsFor([
      {
        parsed: parseSource('acme/skills'),
        skills: [skill('alpha'), skill('beta'), skill('gamma')],
      },
    ]);

    expect(warnings.map((warning) => warning.data)).toEqual([
      {
        skill: 'alpha',
        flagged: ['Gen: high risk', 'Socket: 2 alerts'],
        url: 'https://skills.sh/acme/skills/alpha',
      },
      {
        skill: 'gamma',
        flagged: ['Snyk: medium risk'],
        url: 'https://skills.sh/acme/skills/gamma',
      },
    ]);
    expect(formatError(warnings[0])).toContain(
      'Security audits on skills.sh flag alpha: Gen: high risk, Socket: 2 alerts'
    );
  });

  it('asks once per repository', async () => {
    fetchAuditData.mockResolvedValue({});

    await warningsFor([
      { parsed: parseSource('acme/skills'), skills: [skill('alpha')] },
      {
        parsed: parseSource('https://github.com/acme/skills/tree/main/beta'),
        skills: [skill('beta')],
      },
      { parsed: parseSource('other/repo'), skills: [skill('gamma')] },
    ]);

    expect(lookupGitHubRepo).toHaveBeenCalledTimes(2);
    expect(fetchAuditData.mock.calls).toEqual([
      ['acme/skills', ['alpha', 'beta']],
      ['other/repo', ['gamma']],
    ]);
  });

  it('never sends private or unconfirmed repositories to the audit service', async () => {
    lookupGitHubRepo.mockResolvedValueOnce({ private: true, fullName: null });
    lookupGitHubRepo.mockResolvedValueOnce(null);

    const warnings = await warningsFor([
      { parsed: parseSource('acme/private'), skills: [skill('alpha')] },
      { parsed: parseSource('acme/unknown'), skills: [skill('beta')] },
    ]);

    expect(fetchAuditData).not.toHaveBeenCalled();
    expect(warnings).toEqual([]);
  });

  it('skips sources without audits and runs with telemetry disabled', async () => {
    await warningsFor([
      { parsed: parseSource('./local-skills'), skills: [skill('alpha')] },
      { parsed: parseSource('https://gitlab.com/acme/skills'), skills: [skill('beta')] },
    ]);
    isEnabled.mockReturnValue(false);
    await warningsFor([{ parsed: parseSource('acme/skills'), skills: [skill('gamma')] }]);

    expect(lookupGitHubRepo).not.toHaveBeenCalled();
    expect(fetchAuditData).not.toHaveBeenCalled();
  });

  it('looks up a renamed skill by its source name', async () => {
    fetchAuditData.mockResolvedValue({ alpha: { snyk: audit('critical') } });

    const warnings = await warningsFor([
      { parsed: parseSource('acme/skills'), skills: [skill('mine', 'alpha')] },
    ]);

    expect(fetchAuditData).toHaveBeenCalledWith('acme/skills', ['alpha']);
    expect(warnings.map((warning) => warning.data)).toEqual([
      {
        skill: 'mine',
        flagged: ['Snyk: critical risk'],
        url: 'https://skills.sh/acme/skills/alpha',
      },
    ]);
  });
});

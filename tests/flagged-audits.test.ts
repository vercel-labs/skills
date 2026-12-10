import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PartnerAudit } from '../src/security/audit.ts';
import type { Skill } from '../src/types.ts';

const { lookupGitHubRepo } = vi.hoisted(() => ({
  lookupGitHubRepo: vi.fn(),
}));

vi.mock('../src/sources/parser.ts', async (importActual) => ({
  ...(await importActual<typeof import('../src/sources/parser.ts')>()),
  lookupGitHubRepo,
}));

const { findFlaggedAudits } = await import('../src/security/audit.ts');
const { formatError } = await import('../src/diagnostics.ts');
const { parseSource } = await import('../src/sources/parser.ts');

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

async function flaggedFor(sources: Parameters<typeof findFlaggedAudits>[0]) {
  return [...(await findFlaggedAudits(sources)).values()];
}

describe('findFlaggedAudits', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('DISABLE_TELEMETRY', '');
    vi.stubEnv('DO_NOT_TRACK', '');
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    lookupGitHubRepo.mockResolvedValue({ private: false, fullName: null });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('warns about skills the audits flag, with findings and links', async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            alpha: { ath: audit('high'), socket: audit('safe', 2), snyk: audit('low') },
            beta: { ath: audit('safe'), socket: audit('safe', 0), snyk: audit('low') },
            gamma: { snyk: audit('medium') },
          })
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            audits: [
              {
                provider: 'Socket',
                slug: 'socket',
                status: 'warn',
                summary: 'Broad permissions detected.',
                riskLevel: 'HIGH',
                categories: ['ANOMALY'],
              },
            ],
          })
        )
      )
      .mockResolvedValueOnce(new Response('', { status: 404 }));

    const flagged = await flaggedFor([
      {
        parsed: parseSource('acme/skills'),
        skills: [skill('alpha'), skill('beta'), skill('gamma')],
      },
    ]);

    expect(flagged.map((entry) => entry.diagnostic.data)).toEqual([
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
    expect(formatError(flagged[0]!.diagnostic)).toContain(
      'Security audits on skills.sh flag alpha: Gen: high risk, Socket: 2 alerts'
    );
    expect(flagged[0]!.findings[1]).toMatchObject({
      provider: 'Socket',
      summary: 'Broad permissions detected.',
      reviewUrl: 'https://skills.sh/acme/skills/alpha/security/socket',
    });
  });

  it('asks once per repository', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({})));

    await flaggedFor([
      { parsed: parseSource('acme/skills'), skills: [skill('alpha')] },
      {
        parsed: parseSource('https://github.com/acme/skills/tree/main/beta'),
        skills: [skill('beta')],
      },
      { parsed: parseSource('other/repo'), skills: [skill('gamma')] },
    ]);

    expect(lookupGitHubRepo).toHaveBeenCalledTimes(2);
    const urls = fetchMock.mock.calls.map(([url]) => new URL(String(url)));
    expect(
      urls.map((url) => [url.searchParams.get('source'), url.searchParams.get('skills')])
    ).toEqual([
      ['acme/skills', 'alpha,beta'],
      ['other/repo', 'gamma'],
    ]);
  });

  it('never sends private or unconfirmed repositories to the audit service', async () => {
    lookupGitHubRepo.mockResolvedValueOnce({ private: true, fullName: null });
    lookupGitHubRepo.mockResolvedValueOnce(null);

    const flagged = await flaggedFor([
      { parsed: parseSource('acme/private'), skills: [skill('alpha')] },
      { parsed: parseSource('acme/unknown'), skills: [skill('beta')] },
    ]);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(flagged).toEqual([]);
  });

  it('warns only when GitHub cannot confirm a repository is public', async () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    lookupGitHubRepo.mockResolvedValueOnce({ private: null, fullName: null });
    lookupGitHubRepo.mockResolvedValueOnce({ private: true, fullName: null });
    lookupGitHubRepo.mockResolvedValueOnce(null);

    const flagged = await flaggedFor([
      { parsed: parseSource('acme/unknown'), skills: [skill('alpha')] },
      { parsed: parseSource('acme/private'), skills: [skill('beta')] },
      { parsed: parseSource('acme/hidden'), skills: [skill('gamma')] },
    ]);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(flagged).toEqual([]);
    expect(consoleWarn).toHaveBeenCalledTimes(1);
    expect(String(consoleWarn.mock.calls[0]![0])).toContain(
      'Skipped security assessments for acme/unknown'
    );
  });

  it('skips sources without audits and runs with telemetry disabled', async () => {
    await flaggedFor([
      { parsed: parseSource('./local-skills'), skills: [skill('alpha')] },
      { parsed: parseSource('https://gitlab.com/acme/skills'), skills: [skill('beta')] },
    ]);
    vi.stubEnv('DISABLE_TELEMETRY', '1');
    await flaggedFor([{ parsed: parseSource('acme/skills'), skills: [skill('gamma')] }]);
    vi.stubEnv('DISABLE_TELEMETRY', '');
    vi.stubEnv('DO_NOT_TRACK', '1');
    await flaggedFor([{ parsed: parseSource('acme/skills'), skills: [skill('delta')] }]);

    expect(lookupGitHubRepo).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('looks up a renamed skill by its source name', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ alpha: { snyk: audit('critical') } })))
      .mockResolvedValueOnce(new Response('', { status: 404 }));

    const flagged = await flaggedFor([
      { parsed: parseSource('acme/skills'), skills: [skill('mine', 'alpha')] },
    ]);

    const compactUrl = new URL(String(fetchMock.mock.calls[0]![0]));
    expect(compactUrl.searchParams.get('source')).toBe('acme/skills');
    expect(compactUrl.searchParams.get('skills')).toBe('alpha');
    expect(flagged.map((entry) => entry.diagnostic.data)).toEqual([
      {
        skill: 'mine',
        flagged: ['Snyk: critical risk'],
        url: 'https://skills.sh/acme/skills/alpha',
      },
    ]);
  });
});

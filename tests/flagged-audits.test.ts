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
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as p from '@clack/prompts';
import { diagnostics } from '../diagnostics.ts';
import { stripTerminalEscapes } from '../skills/sanitize.ts';
import {
  buildJsonSecurity,
  buildSecurityLines,
  confirmFlaggedSkill,
  extractSkillFindings,
  fetchAuditData,
  hasCriticalAudits,
  hasCriticalFindings,
  isCriticalAudit,
  isFlaggedAudit,
  setAuditPolicy,
  type AuditResponse,
  type FlaggedSkillAudit,
} from './audit.ts';

vi.mock('@clack/prompts', async (importActual) => ({
  ...(await importActual<typeof import('@clack/prompts')>()),
  confirm: vi.fn(),
}));

const skills = [
  {
    slug: 'connected-service-automation',
    displayName: 'connected-service-automation',
  },
];

function render(auditData: AuditResponse): string {
  return stripTerminalEscapes(
    buildSecurityLines(auditData, skills, 'colinalexander/super-skills').join('\n')
  );
}

describe('fetchAuditData', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    vi.stubEnv('DISABLE_TELEMETRY', '');
    vi.stubEnv('DO_NOT_TRACK', '');
  });

  afterEach(() => {
    setAuditPolicy(undefined);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('enriches only flagged skills and deduplicates slugs', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            warned: {
              socket: {
                risk: 'medium',
                alerts: 1,
                analyzedAt: '2026-08-31T00:00:00Z',
              },
            },
            safe: {
              socket: {
                risk: 'safe',
                alerts: 0,
                analyzedAt: '2026-08-31T00:00:00Z',
              },
            },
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
                summary: 'One actionable warning.',
                auditedAt: '2026-08-31T00:00:00Z',
                riskLevel: 'MEDIUM',
              },
            ],
          })
        )
      );
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchAuditData('owner/repo', ['warned', 'safe', 'warned']);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams.get('skills')).toBe(
      'warned,safe'
    );
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
      'https://skills.sh/api/v1/skills/audit/owner%2Frepo/warned'
    );
    expect(result?.warned?.socket).toMatchObject({
      provider: 'Socket',
      status: 'warn',
      summary: 'One actionable warning.',
      riskLevel: 'MEDIUM',
    });
    expect(result?.safe?.socket?.summary).toBeUndefined();
  });

  it('skips critical skills excluded by audit.exclude', async () => {
    setAuditPolicy({ enabled: true, exclude: ['owner/repo@excluded-skill'] });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchAuditData('owner/repo', ['excluded-skill']);

    expect(result).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('risk-tier audit helpers and confirmFlaggedSkill', () => {
  const makeFlagged = (severity: 'medium' | 'high' | 'critical'): FlaggedSkillAudit => {
    const url = 'https://skills.sh/owner/repo/alpha';
    return {
      skill: { name: 'alpha', description: 'alpha', path: '/tmp/alpha' },
      source: 'owner/repo',
      slug: 'alpha',
      url,
      findings: [
        {
          providerKey: 'snyk',
          provider: 'Snyk',
          shortSummary: `Snyk: ${severity} risk`,
          label: `FAIL · ${severity.toUpperCase()}`,
          status: 'fail',
          severity,
          summary: `${severity} risk finding.`,
          categories: [],
          reviewUrl: `${url}/security/snyk`,
        },
      ],
      diagnostic: diagnostics.SKILLS_AUDIT_FLAGGED({
        skill: 'alpha',
        flagged: [`Snyk: ${severity} risk`],
        url,
      }),
    };
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('classifies critical audits via risk or riskLevel while keeping medium/high non-critical', () => {
    const criticalByRisk = { risk: 'critical' as const, analyzedAt: '2026-11-01' };
    const criticalByLevel = {
      risk: 'high' as const,
      riskLevel: 'CRITICAL',
      analyzedAt: '2026-11-01',
    };
    const highOnly = { risk: 'high' as const, riskLevel: 'HIGH', analyzedAt: '2026-11-01' };
    const mediumOnly = { risk: 'medium' as const, analyzedAt: '2026-11-01' };

    expect(isCriticalAudit(criticalByRisk)).toBe(true);
    expect(isCriticalAudit(criticalByLevel)).toBe(true);
    expect(isFlaggedAudit(criticalByLevel)).toBe(true);
    expect(isCriticalAudit(highOnly)).toBe(false);
    expect(isCriticalAudit(mediumOnly)).toBe(false);

    expect(
      hasCriticalAudits({ a: { snyk: criticalByRisk }, b: { snyk: highOnly } }, ['a', 'b'])
    ).toBe(true);
    expect(hasCriticalAudits({ b: { snyk: highOnly }, c: { snyk: mediumOnly } }, ['b', 'c'])).toBe(
      false
    );

    // Summary risk === 'critical' stays critical even if detail riskLevel differs.
    const findings = extractSkillFindings(
      { snyk: { risk: 'critical', riskLevel: 'HIGH', analyzedAt: '2026-11-01' } },
      'owner/repo',
      'alpha'
    );
    expect(hasCriticalFindings(findings)).toBe(true);
  });

  it('prompts on critical when interactive, warns on medium/high when non-interactive, blocks critical without explicitYes, and bypasses with explicitYes', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(p.confirm).mockResolvedValueOnce(false);
    const onDecline = vi.fn();

    // Interactive prompt on critical (defaults to No)
    const interactiveAllowed = await confirmFlaggedSkill(makeFlagged('critical'), {
      prompt: true,
      message: (name) => `Proceed with ${name}?`,
      onDecline,
    });
    expect(interactiveAllowed).toBe(false);
    expect(p.confirm).toHaveBeenCalledWith({
      message: 'Proceed with alpha?',
      initialValue: false,
    });
    expect(onDecline).toHaveBeenCalledWith('alpha');

    // Non-interactive without explicitYes: medium/high warns and proceeds
    expect(
      await confirmFlaggedSkill(makeFlagged('medium'), {
        prompt: false,
        explicitYes: false,
        message: (name) => `Proceed with ${name}?`,
      })
    ).toBe(true);
    expect(
      await confirmFlaggedSkill(makeFlagged('high'), {
        prompt: false,
        explicitYes: false,
        message: (name) => `Proceed with ${name}?`,
      })
    ).toBe(true);

    // Non-interactive without explicitYes: critical throws SKILLS_AUDIT_BLOCKED
    let thrown: unknown;
    try {
      await confirmFlaggedSkill(makeFlagged('critical'), {
        prompt: false,
        explicitYes: false,
        message: (name) => `Proceed with ${name}?`,
      });
    } catch (error) {
      thrown = error;
    }
    expect(diagnostics.SKILLS_AUDIT_BLOCKED.is(thrown)).toBe(true);
    expect((thrown as { data: unknown }).data).toEqual({
      skills: ['alpha'],
      url: 'https://skills.sh/owner/repo/alpha',
    });

    // Non-interactive with explicitYes: critical warns and proceeds
    expect(
      await confirmFlaggedSkill(makeFlagged('critical'), {
        prompt: false,
        explicitYes: true,
        message: (name) => `Proceed with ${name}?`,
      })
    ).toBe(true);
  });
});

describe('buildSecurityLines', () => {
  it('shows enriched warning details and a provider-specific review URL', () => {
    const output = render({
      'connected-service-automation': {
        socket: {
          risk: 'medium',
          alerts: 1,
          analyzedAt: '2026-08-31T00:00:00Z',
          provider: 'Socket',
          status: 'warn',
          summary: 'Broad scope permits high-impact external actions.',
          riskLevel: 'MEDIUM',
          categories: ['ANOMALY'],
        },
      },
    });

    expect(output).toContain('Review before installing:');
    expect(output).toContain('connected-service-automation');
    expect(output).toContain('Socket · Medium · ANOMALY');
    expect(output).toContain('Broad scope permits high-impact external actions.');
    expect(output).toContain(
      'https://skills.sh/colinalexander/super-skills/connected-service-automation'
    );
  });

  it('falls back to the compact alert when detail enrichment is unavailable', () => {
    const output = render({
      'connected-service-automation': {
        socket: {
          risk: 'low',
          alerts: 1,
          analyzedAt: '2026-08-31T00:00:00Z',
        },
      },
    });

    expect(output).toContain('connected-service-automation');
    expect(output).toContain('Socket · Low');
    expect(output).toContain('1 alert reported.');
    expect(output).toContain('/connected-service-automation');
  });
});

describe('buildJsonSecurity', () => {
  it('returns compact JSON with flagged=false when all audits pass', () => {
    const json = buildJsonSecurity(
      {
        safe: {
          ath: { risk: 'safe', analyzedAt: '2026-08-31T00:00:00Z' },
          socket: { risk: 'safe', alerts: 0, analyzedAt: '2026-08-31T00:00:00Z' },
        },
      },
      'safe',
      'owner/repo'
    );

    expect(json).toEqual({
      gen: 'safe',
      socket: '0 alerts',
      flagged: false,
      details: 'https://skills.sh/owner/repo',
    });
  });

  it('includes sanitized findings and review URLs when flagged', () => {
    const json = buildJsonSecurity(
      {
        risky: {
          snyk: {
            risk: 'high',
            analyzedAt: '2026-08-31T00:00:00Z',
            provider: 'Snyk',
            status: 'fail',
            summary: '\u001b[31mExecutes arbitrary shell\u001b[0m',
            riskLevel: 'HIGH',
            categories: ['COMMAND_EXECUTION'],
          },
        },
      },
      'risky',
      'owner/repo'
    );

    expect(json).toEqual({
      snyk: 'high',
      flagged: true,
      findings: [
        {
          provider: 'Snyk',
          status: 'fail',
          severity: 'high',
          summary: 'Executes arbitrary shell',
          categories: ['COMMAND_EXECUTION'],
          reviewUrl: 'https://skills.sh/owner/repo/risky/security/snyk',
        },
      ],
      details: 'https://skills.sh/owner/repo',
    });
  });
});

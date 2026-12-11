import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stripTerminalEscapes } from '../skills/sanitize.ts';
import {
  buildJsonSecurity,
  buildSecurityLines,
  fetchAuditData,
  type AuditResponse,
} from './audit.ts';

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
    expect(output).toContain('connected-service-automation · Socket · WARN · MEDIUM · ANOMALY');
    expect(output).toContain('Broad scope permits high-impact external actions.');
    expect(output).toContain(
      'https://skills.sh/colinalexander/super-skills/connected-service-automation/security/socket'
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

    expect(output).toContain('connected-service-automation · Socket · WARN · LOW');
    expect(output).toContain('1 alert reported.');
    expect(output).toContain('/connected-service-automation/security/socket');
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

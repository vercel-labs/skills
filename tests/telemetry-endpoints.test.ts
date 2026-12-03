import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushTelemetry, track } from '../src/utils/telemetry.ts';
import { fetchAuditData } from '../src/security/audit.ts';

describe('direct telemetry endpoints', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubEnv('DO_NOT_TRACK', '');
    vi.stubEnv('DISABLE_TELEMETRY', '');
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset().mockResolvedValue({ ok: true, json: async () => ({}) });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('sends event and audit requests directly to skills.sh with their query data', async () => {
    track({ event: 'install', source: 'mattpocock/skills', skills: 'ask-matt' });
    await flushTelemetry(1);
    expect(await fetchAuditData('mattpocock/skills', ['ask-matt', 'tdd'])).toEqual({});
    const event = new URL(fetchMock.mock.calls[0]![0]);
    const audit = new URL(fetchMock.mock.calls[1]![0]);
    expect(event.origin + event.pathname).toBe('https://www.skills.sh/tele/t');
    expect(event.searchParams.get('event')).toBe('install');
    expect(event.searchParams.get('source')).toBe('mattpocock/skills');
    expect(event.searchParams.get('skills')).toBe('ask-matt');
    expect(audit.origin + audit.pathname).toBe('https://www.skills.sh/tele/audit');
    expect(audit.searchParams.get('source')).toBe('mattpocock/skills');
    expect(audit.searchParams.get('skills')).toBe('ask-matt,tdd');
  });

  it.each([
    ['DO_NOT_TRACK', '1'],
    ['DO_NOT_TRACK', 'true'],
    ['DISABLE_TELEMETRY', '1'],
    ['DISABLE_TELEMETRY', 'true'],
  ])('honors %s=%s for both endpoints', async (env, value) => {
    vi.stubEnv(env, value);
    track({ event: 'install', source: 'mattpocock/skills', skills: 'ask-matt' });
    expect(await fetchAuditData('mattpocock/skills', ['ask-matt'])).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['DO_NOT_TRACK', '0'],
    ['DO_NOT_TRACK', 'false'],
    ['DISABLE_TELEMETRY', '0'],
    ['DISABLE_TELEMETRY', 'false'],
  ])('keeps telemetry and audits enabled when %s=%s', async (env, value) => {
    vi.stubEnv(env, value);
    track({ event: 'install', source: 'mattpocock/skills', skills: 'ask-matt' });
    await flushTelemetry(1);
    expect(await fetchAuditData('mattpocock/skills', ['ask-matt'])).toEqual({});
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('clears the exit timeout once telemetry settles', async () => {
    vi.useFakeTimers();
    try {
      track({ event: 'install', source: 'mattpocock/skills', skills: 'ask-matt' });
      await flushTelemetry(5000);
      // A lingering 5s timer holds the event loop at exit (5s hang) and
      // invites forced-exit races; settle must cancel it.
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('passes an AbortSignal to fetch and aborts in-flight requests on timeout', async () => {
    let capturedSignal: AbortSignal | undefined;
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal as AbortSignal;
      return new Promise(() => {}); // never resolves
    });

    track({ event: 'install', source: 'mattpocock/skills', skills: 'ask-matt' });
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    await flushTelemetry(10);
    expect(capturedSignal?.aborted).toBe(true);
  });
});

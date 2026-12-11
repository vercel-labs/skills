import { afterEach, describe, expect, it, vi } from 'vitest';
import { searchSkills } from '../index.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('searchSkills', () => {
  it('leaves out installs and url when skills.sh does not report them', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ skills: [{ id: '', source: 'vercel/next.js', name: 'bare' }] })
    );

    const { skills } = await searchSkills('bare');

    expect(skills).toEqual([{ name: 'bare', source: 'vercel/next.js@bare', match: 'exact' }]);
    expect(Object.keys(skills[0]!)).toEqual(['name', 'source', 'match']);
  });

  it('passes the cancellation signal through to the search request', async () => {
    const controller = new AbortController();
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, options) => {
      return new Promise<Response>((_, reject) => {
        const signal = options?.signal;
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });

    const search = searchSkills('next', { signal: controller.signal });
    expect(fetch.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
    controller.abort();
    await expect(search).rejects.toBe(controller.signal.reason);
  });
});

import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchConcurrency, httpConcurrency, mapConcurrent } from '../src/utils/concurrency.ts';

describe('mapConcurrent', () => {
  it('keeps input order even when later items finish first', async () => {
    const result = await mapConcurrent(
      [30, 10, 20],
      (ms) => new Promise<number>((resolve) => setTimeout(() => resolve(ms), ms)),
      3
    );
    expect(result).toEqual([30, 10, 20]);
  });

  it('never runs more than `limit` items at once', async () => {
    let inFlight = 0;
    let peak = 0;
    await mapConcurrent(
      Array.from({ length: 6 }, (_, i) => i),
      async () => {
        peak = Math.max(peak, ++inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
      },
      2
    );
    expect(peak).toBe(2);
  });

  it('returns an empty array for no items', async () => {
    await expect(mapConcurrent([], async () => 1)).resolves.toEqual([]);
  });
});

describe('concurrency limits', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('ignores invalid SKILLS_CLONE_CONCURRENCY', () => {
    const invalidValues = [
      undefined,
      '',
      '   ',
      '0',
      '-5',
      'NaN',
      'Infinity',
      '50MB',
      '10m',
      '12.5',
      '10abc',
      '1e3',
      '0x10',
      '+10',
      ' 10 ',
      '9007199254740992',
      'many',
    ];
    for (const value of invalidValues) {
      vi.stubEnv('SKILLS_CLONE_CONCURRENCY', value);
      expect.soft(fetchConcurrency(), JSON.stringify(value)).toBe(4);
      expect.soft(httpConcurrency(), JSON.stringify(value)).toBe(10);
    }
  });

  it('honours valid SKILLS_CLONE_CONCURRENCY', () => {
    for (const [value, limit] of [
      ['1', 1],
      ['8', 8],
      ['008', 8],
      ['9007199254740991', Number.MAX_SAFE_INTEGER],
    ] as const) {
      vi.stubEnv('SKILLS_CLONE_CONCURRENCY', value);
      expect(fetchConcurrency()).toBe(limit);
      expect(httpConcurrency()).toBe(limit);
    }
  });
});

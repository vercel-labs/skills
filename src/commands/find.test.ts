import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as detectAgent from '../agents/detect.ts';
import { parseFindOptions, runFind, searchSkills, searchSkillsAPI } from './find.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('navigates search results with Ctrl+P/Ctrl+N while plain p/n still search', async () => {
  vi.useFakeTimers();
  vi.spyOn(detectAgent, 'isRunningInAgent').mockResolvedValue(false);
  vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.stubEnv('DISABLE_TELEMETRY', '1');
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      skills: ['one', 'two', 'three'].map((name, index) => ({
        id: `owner/repo/${name}`,
        name,
        source: 'owner/repo',
        installs: 3 - index,
      })),
    }),
  });
  vi.stubGlobal('fetch', fetchMock);
  const originalTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const originalRawMode = Object.getOwnPropertyDescriptor(process.stdin, 'setRawMode');
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
  Object.defineProperty(process.stdin, 'setRawMode', { configurable: true, value: vi.fn() });
  const prompt = runFind([]);

  try {
    await vi.advanceTimersByTimeAsync(0);
    for (const name of ['p', 'n']) {
      process.stdin.emit('keypress', name, { name, sequence: name });
    }
    await vi.advanceTimersByTimeAsync(300);
    expect(new URL(fetchMock.mock.calls[0]![0]).searchParams.get('q')).toBe('pn');

    for (const [name, expected] of [
      ['p', 'one'],
      ['n', 'two'],
      ['n', 'three'],
      ['n', 'three'],
      ['p', 'two'],
    ]) {
      write.mockClear();
      process.stdin.emit('keypress', '', { name, ctrl: true });
      const output = stripVTControlCharacters(write.mock.calls.map(([text]) => text).join(''));
      expect(output).toContain(`> ${expected} `);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  } finally {
    process.stdin.emit('keypress', '', { name: 'escape' });
    await prompt;
    for (const [key, descriptor] of [
      ['isTTY', originalTTY],
      ['setRawMode', originalRawMode],
    ] as const) {
      if (descriptor) Object.defineProperty(process.stdin, key, descriptor);
      else Reflect.deleteProperty(process.stdin, key);
    }
  }
});

describe('parseFindOptions', () => {
  it('rejects missing and invalid owners', () => {
    expect(parseFindOptions(['react', '--owner']).errors.map((e) => e.message)).toEqual([
      '--owner requires a GitHub owner',
    ]);
    expect(
      parseFindOptions(['react', '--owner', 'not/an/owner']).errors.map((e) => e.message)
    ).toEqual(['--owner must be a valid GitHub owner']);
  });
});

describe('searchSkillsAPI', () => {
  it('sends the owner as an API query parameter', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ skills: [] }),
    });
    vi.stubGlobal('fetch', fetchMock);

    await searchSkillsAPI('react native', 'vercel');

    const url = new URL(fetchMock.mock.calls[0]![0] as string);
    expect(url.pathname).toBe('/api/search');
    expect(url.searchParams.get('q')).toBe('react native');
    expect(url.searchParams.get('owner')).toBe('vercel');
    expect(url.searchParams.has('limit')).toBe(false);
  });
});

describe('searchSkills', () => {
  const skill = (name: string, installs = 1) => ({
    id: `owner/repo/${name}`,
    name,
    installs,
    source: 'owner/repo',
  });

  function stubSearch(byQuery: Record<string, ReturnType<typeof skill>[]>) {
    const fetchMock = vi.fn(async (input: string) => {
      const q = new URL(input).searchParams.get('q') ?? '';
      return { ok: true, json: async () => ({ skills: byQuery[q] ?? [] }) };
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('appends partial matches when an extra term hides a relevant skill', async () => {
    const fetchMock = stubSearch({
      'next bundle analyzer': [skill('next-bundle-analyzer')],
      'bundle analyzer': [skill('bundle-analyzer'), skill('next-bundle-analyzer')],
      'next analyzer': [skill('next-bundle-analyzer')],
      'next bundle': [skill('next-bundle-optimizer', 3700), skill('next-perf')],
    });

    const result = await searchSkills('next bundle analyzer');

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(result.exactCount).toBe(1);
    expect(result.skills.map((s) => s.name)).toEqual([
      'next-bundle-analyzer',
      'next-bundle-optimizer',
      'bundle-analyzer',
      'next-perf',
    ]);
  });

  it('labels partial matches in non-interactive output', async () => {
    stubSearch({ 'next bundle': [skill('next-bundle-optimizer')] });
    vi.stubEnv('DISABLE_TELEMETRY', '1');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runFind(['next', 'bundle', 'analyzer']);

    const output = log.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(output).toContain('No skills matched every term');
    expect(output).toContain('owner/repo@next-bundle-optimizer');
  });
});

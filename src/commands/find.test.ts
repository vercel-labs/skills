import { afterEach, describe, expect, it, vi } from 'vitest';
import { stripVTControlCharacters } from 'node:util';
import { getSearchApiBase } from '../sources/search.ts';
import { parseFindOptions, runFind, searchSkills, searchSkillsAPI } from './find.ts';
import * as detectAgent from '../agents/detect.ts';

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
  it('separates and normalizes an owner from a multi-word query', () => {
    expect(parseFindOptions(['react', 'native', '--owner', 'Vercel'])).toEqual({
      query: 'react native',
      options: { owner: 'vercel' },
      errors: [],
    });
  });

  it('supports the --owner=value form', () => {
    expect(parseFindOptions(['--owner=vercel-labs', 'next'])).toEqual({
      query: 'next',
      options: { owner: 'vercel-labs' },
      errors: [],
    });
  });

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

  it('preserves API relevance order over install counts', async () => {
    const skills = [
      {
        id: 'owner/repo/eval-harness',
        name: 'eval-harness',
        installs: 100,
        source: 'owner/repo',
      },
      {
        id: 'owner/repo/hyperframes-registry',
        name: 'hyperframes-registry',
        installs: 732200,
        source: 'owner/repo',
      },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ skills }),
      })
    );

    const results = await searchSkillsAPI('eval');

    expect(results.map((skill) => skill.name)).toEqual(['eval-harness', 'hyperframes-registry']);
  });

  it('prints every result in API order for a non-interactive query', async () => {
    const skills = Array.from({ length: 25 }, (_, index) => ({
      id: `owner/repo/skill-${index + 1}`,
      name: `skill-${index + 1}`,
      installs: index + 1,
      source: 'owner/repo',
    }));
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ skills }),
      })
    );
    vi.stubEnv('DISABLE_TELEMETRY', '1');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runFind(['owner/repo']);

    const output = log.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(output).toContain('owner/repo@skill-1');
    expect(output).toContain('owner/repo@skill-25');
    expect(output.indexOf('owner/repo@skill-1')).toBeLessThan(
      output.indexOf('owner/repo@skill-25')
    );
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

  it('does not fan out when the exact query has enough results', async () => {
    const many = Array.from({ length: 10 }, (_, i) => skill(`s-${i}`));
    const fetchMock = stubSearch({ 'next bundle analyzer': many });

    const result = await searchSkills('next bundle analyzer');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.exactCount).toBe(10);
  });

  it('does not fan out for single-term queries', async () => {
    const fetchMock = stubSearch({});
    await searchSkills('analyzer');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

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

  it('ranks skills found by more subqueries first', async () => {
    stubSearch({
      'a b': [skill('only-ab')],
      'a c': [skill('both')],
      'b c': [skill('both')],
    });

    const result = await searchSkills('a b c');

    expect(result.exactCount).toBe(0);
    expect(result.skills.map((s) => s.name)).toEqual(['both', 'only-ab']);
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

  it('uses normalized and sanitized SKILLS_API_URL for search requests and rendered links', async () => {
    const fetchMock = stubSearch({
      react: [skill('react-best-practices')],
    });
    vi.stubEnv('SKILLS_API_URL', '\x1b[31mhttps://hub.internal.example/skills///\x1b[0m\n');
    vi.stubEnv('DISABLE_TELEMETRY', '1');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runFind(['react']);

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://hub.internal.example/skills/api/search?q=react'
    );
    const output = log.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(output).toContain('https://hub.internal.example/skills/owner/repo/react-best-practices');
    expect(output).not.toContain('https://skills.sh');
    expect(output).not.toContain('\x1b[31m');
  });
});

describe('getSearchApiBase', () => {
  it('defaults to https://skills.sh when unset, blank, or only slashes', () => {
    vi.stubEnv('SKILLS_API_URL', '');
    expect(getSearchApiBase()).toBe('https://skills.sh');

    vi.stubEnv('SKILLS_API_URL', '   ');
    expect(getSearchApiBase()).toBe('https://skills.sh');

    vi.stubEnv('SKILLS_API_URL', '///');
    expect(getSearchApiBase()).toBe('https://skills.sh');
  });

  it('strips trailing slashes and terminal escape sequences', () => {
    vi.stubEnv('SKILLS_API_URL', 'https://hub.internal.example///');
    expect(getSearchApiBase()).toBe('https://hub.internal.example');

    vi.stubEnv(
      'SKILLS_API_URL',
      '\x1b]8;;https://evil.example\x07https://hub.internal.example/sub/\x1b]8;;\x07'
    );
    expect(getSearchApiBase()).toBe('https://hub.internal.example/sub');
  });
});

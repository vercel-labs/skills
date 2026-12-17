import { PassThrough } from 'node:stream';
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

interface PromptContext {
  stdin: PassThrough & { isTTY: boolean; setRawMode: ReturnType<typeof vi.fn> };
  write: ReturnType<typeof vi.spyOn>;
  output: () => string;
  queries: () => (string | null)[];
}

async function withPrompt(test: (prompt: PromptContext) => Promise<void>) {
  vi.useFakeTimers();
  vi.spyOn(detectAgent, 'isRunningInAgent').mockResolvedValue(false);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(stdin as unknown as typeof process.stdin);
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
  const output = () => stripVTControlCharacters(write.mock.calls.map(([text]) => text).join(''));
  const queries = () => fetchMock.mock.calls.map(([url]) => new URL(url).searchParams.get('q'));

  const prompt = runFind([]);
  try {
    await vi.advanceTimersByTimeAsync(0);
    await test({ stdin, write, output, queries });
  } finally {
    stdin.emit('keypress', '', { name: 'escape', sequence: '\x1b' });
    await prompt;
    stdin.destroy();
  }
  expect(stdin.listenerCount('keypress')).toBe(0);
  expect(stdin.setRawMode).toHaveBeenLastCalledWith(false);
}

it('accepts printable Unicode input and counts supplementary chars as one code point', async () => {
  await withPrompt(async ({ stdin, write, output, queries }) => {
    stdin.write('𠮷');
    await vi.advanceTimersByTimeAsync(300);
    expect(output()).toContain('Search skills: 𠮷_');
    expect(queries()).toEqual([]);

    write.mockClear();
    stdin.write('中');
    await vi.advanceTimersByTimeAsync(300);
    expect(output()).toContain('Search skills: 𠮷中_');
    expect(queries()).toEqual(['𠮷中']);

    write.mockClear();
    stdin.write('\x7f\x7f\x1b[200~café\x1b[201~');
    await vi.advanceTimersByTimeAsync(300);
    expect(output()).toContain('Search skills: café_');
    expect(queries()).toEqual(['𠮷中', 'café']);
  });
});

it('removes one Unicode code point and ignores control, separator, and surrogate input', async () => {
  await withPrompt(async ({ stdin, write, output, queries }) => {
    stdin.write('ab😀');
    write.mockClear();
    stdin.write('\x7f\x1b[A\x1b[B\x1b[3~\x0e\x10\t\n\u009b\u2028\u2029');
    stdin.emit('keypress', '\uD83D', { sequence: '\uD83D' });
    await vi.advanceTimersByTimeAsync(300);
    expect(output()).toContain('Search skills: ab_');
    expect(queries()).toEqual(['ab']);
  });
});

it('navigates search results with Ctrl+P/Ctrl+N while plain p/n still search', async () => {
  await withPrompt(async ({ stdin, write, output, queries }) => {
    for (const name of ['p', 'n']) {
      stdin.emit('keypress', name, { name, sequence: name });
    }
    await vi.advanceTimersByTimeAsync(300);
    expect(queries()).toEqual(['pn']);

    for (const [name, expected] of [
      ['p', 'one'],
      ['n', 'two'],
      ['n', 'three'],
      ['n', 'three'],
      ['p', 'two'],
    ]) {
      write.mockClear();
      stdin.emit('keypress', '', { name, ctrl: true });
      expect(output()).toContain(`> ${expected} `);
    }
    expect(queries()).toEqual(['pn']);
  });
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

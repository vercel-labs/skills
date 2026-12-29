import { PassThrough } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as parser from '../sources/parser.ts';
import * as add from './add/add.ts';
import * as detectAgent from '../agents/detect.ts';
import { parseFindOptions, runFind, searchSkills, searchSkillsAPI } from './find.ts';

function mockTerminal() {
  vi.useFakeTimers();
  vi.spyOn(detectAgent, 'isRunningInAgent').mockResolvedValue(false);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(stdin as unknown as typeof process.stdin);
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.stubEnv('DISABLE_TELEMETRY', '1');
  return { stdin, write, log };
}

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

async function withPrompt(
  test: (prompt: PromptContext) => Promise<void>,
  names = ['one', 'two', 'three']
) {
  const { stdin, write } = mockTerminal();
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      skills: names.map((name, index) => ({
        id: `owner/repo/${name}`,
        name,
        source: 'owner/repo',
        installs: names.length - index,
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
      expect(output()).toContain(`❯ ${expected} `);
    }
    expect(queries()).toEqual(['pn']);
  });
});

it('keeps the selection visible past eight rows and installs the highlighted result on Enter', async () => {
  const names = Array.from({ length: 10 }, (_, i) => `demo${i + 1}`);
  vi.spyOn(parser, 'isRepoPrivate').mockResolvedValue(false);
  const runAdd = vi.spyOn(add, 'runAdd').mockResolvedValue(undefined);

  await withPrompt(async ({ stdin, write, output }) => {
    stdin.write('demo');
    await vi.advanceTimersByTimeAsync(300);
    stdin.write('\x1b[B'.repeat(8));

    write.mockClear();
    stdin.write('\x1b[B');
    expect(output().match(/❯ \S+/g)).toEqual(['❯ demo10']);

    write.mockClear();
    stdin.write('\x1b[A');
    expect(output().match(/❯ \S+/g)).toEqual(['❯ demo9']);
    stdin.write('\r');
  }, names);

  expect(runAdd).toHaveBeenCalledWith(
    ['owner/repo'],
    expect.objectContaining({ skill: ['demo9'] })
  );
});

function mockSelection() {
  vi.spyOn(parser, 'isRepoPrivate').mockResolvedValue(true);
  return vi.spyOn(add, 'runAdd').mockResolvedValue(undefined);
}

function searchResponse(...names: string[]) {
  return Response.json({
    skills: names.map((name) => ({
      id: `owner/repo/${name}`,
      name,
      source: 'owner/repo',
      installs: 1,
    })),
  });
}

it.each(['r', ''])('cannot select a late result after backspacing to "%s"', async (query) => {
  const install = mockSelection();
  await withPrompt(async ({ stdin, write, output, queries }) => {
    const pending = Promise.withResolvers<Response>();
    vi.mocked(fetch).mockReturnValueOnce(pending.promise);
    stdin.write('re');
    await vi.advanceTimersByTimeAsync(250);
    expect(queries()).toEqual(['re']);

    stdin.write(query ? '\x7f' : '\x7f\x7f');
    const frame = output().split('Search skills: ').at(-1);
    expect(frame?.startsWith(`${query}_\n\nStart typing to search (min 2 chars)`)).toBe(true);
    write.mockClear();
    pending.resolve(searchResponse('stale-re'));
    await vi.advanceTimersByTimeAsync(0);
    const redrawn = output();
    stdin.write('\r');
    await vi.advanceTimersByTimeAsync(0);
    expect(install).not.toHaveBeenCalled();
    expect(redrawn).toBe('');
  });
});

it.each(['success', 'empty'])(
  'keeps the highlighted react result after a late re %s',
  async (outcome) => {
    const install = mockSelection();
    await withPrompt(async ({ stdin, write, output, queries }) => {
      const first = Promise.withResolvers<Response>();
      const second = Promise.withResolvers<Response>();
      vi.mocked(fetch).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      stdin.write('re');
      await vi.advanceTimersByTimeAsync(250);
      expect(queries()).toEqual(['re']);
      await vi.advanceTimersByTimeAsync(25);
      stdin.write('act');
      await vi.advanceTimersByTimeAsync(150);
      expect(queries()).toEqual(['re', 'react']);

      await vi.advanceTimersByTimeAsync(35);
      write.mockClear();
      second.resolve(searchResponse('other-react', 'fresh-react'));
      await vi.advanceTimersByTimeAsync(0);
      stdin.write('\x1b[B');
      await vi.advanceTimersByTimeAsync(40);
      const freshFrame = output().split('Search skills: ').at(-1);
      expect(freshFrame).toMatch(/^react_[\s\S]*❯ fresh-react /);
      first.resolve(outcome === 'empty' ? searchResponse() : searchResponse('stale-re'));
      await vi.advanceTimersByTimeAsync(10);
      const lastFrame = output().split('Search skills: ').at(-1);
      stdin.write('\r');
      expect.soft(lastFrame).toBe(freshFrame);
    });
    expect(install).toHaveBeenCalledExactlyOnceWith(
      ['owner/repo'],
      expect.objectContaining({ skill: ['fresh-react'] })
    );
  }
);

it('ignores Enter while a new query is waiting to replace displayed results', async () => {
  const install = mockSelection();
  await withPrompt(async ({ stdin, queries }) => {
    stdin.write('re');
    await vi.advanceTimersByTimeAsync(300);
    stdin.write('act');
    stdin.write('\r');
    await vi.advanceTimersByTimeAsync(300);
    expect(install).not.toHaveBeenCalled();
    expect(queries()).toEqual(['re', 'react']);
    stdin.write('\r');
  });
  expect(install).toHaveBeenCalledTimes(1);
});

it('invalidates an earlier search even when the same query is retyped', async () => {
  await withPrompt(async ({ stdin, write, queries }) => {
    const first = Promise.withResolvers<Response>();
    vi.mocked(fetch).mockReturnValueOnce(first.promise);
    stdin.write('re');
    await vi.advanceTimersByTimeAsync(250);
    stdin.write('\x7fe');
    write.mockClear();
    first.resolve(searchResponse('stale-re'));
    await vi.advanceTimersByTimeAsync(249);
    expect(write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(queries()).toEqual(['re', 're']);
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

  it.each([
    ['HTTP 503', () => Promise.resolve(new Response(null, { status: 503 }))],
    ['network error', () => Promise.reject(new TypeError('fetch failed'))],
    ['invalid JSON', () => Promise.resolve(new Response('<html>blocked</html>'))],
  ] as const)('reports %s without starting fallback searches', async (_, fail) => {
    const fetchMock = vi.fn(fail);
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('DISABLE_TELEMETRY', '1');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const previous = process.exitCode;
    try {
      await runFind(['react native']);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('SKILLS_SEARCH_FAILED'));
      expect(log).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = previous;
    }
  });

  it('keeps exact results when optional searches fail', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ skills: [skill('react-native')] }))
        .mockRejectedValue(new Error('offline'))
    );
    const result = await searchSkills('react native');
    expect(result.exactCount).toBe(1);
    expect(result.skills.map((s) => s.name)).toEqual(['react-native']);
  });

  it('recovers from a failed search when the prompt query changes', async () => {
    await withPrompt(async ({ stdin, output, write }) => {
      vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 503 }));
      stdin.write('re');
      await vi.advanceTimersByTimeAsync(300);
      expect(output()).toContain('HTTP 503');
      expect(output()).not.toContain('No skills found');
      write.mockClear();
      stdin.write('a');
      await vi.advanceTimersByTimeAsync(300);
      expect(output()).not.toContain('HTTP 503');
      expect(output()).toContain('owner/repo');
    });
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

  it.each([
    [
      'Verify the Stripe webhook signatures, and avoid duplicate payment events in Node.',
      ['stripe-webhooks', 'payment-retries'],
    ],
    ['How do I connect Google Sheets and Google Drive?', ['drive-sync']],
    ['Can you find me a skill for Kubernetes?', ['kubernetes-deploy']],
    ['What does "npm run build:prod" do in this repo?', ['prod-build']],
    ['next bundle analyzer report for webpack', ['bundle-report']],
  ])('finds partial matches for "%s"', async (query, expected) => {
    const catalog = {
      'avoid-regressions': 'avoid regressions',
      'bundle-optimizer': 'next bundle optimizer',
      'bundle-report': 'next bundle analyzer report webpack',
      'drive-sync': 'back up google drive',
      'kubernetes-deploy': 'deploy to kubernetes',
      'payment-retries': 'retry a duplicate payment',
      'prod-build': 'run the build for prod',
      'stripe-webhooks': 'verify stripe webhook signatures',
    };
    // Like skills.sh, only return the skills that match every term.
    const fetchMock = vi.fn(async (input: string) => {
      const terms = new URL(input).searchParams.get('q')!.toLowerCase().match(/\w+/g)!;
      const matches = Object.entries(catalog).filter(([, text]) =>
        terms.every((term) => text.split(' ').includes(term))
      );
      return Response.json({ skills: matches.map(([name]) => skill(name)) });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await searchSkills(query);

    expect(result.exactCount).toBe(0);
    expect(result.skills.map((s) => s.name)).toEqual(expected);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(7);
  });

  it('prints reusable add arguments for mixed repository and well-known results', async () => {
    const url = 'https://registry.example/catalog';
    stubSearch({
      test: [
        skill('demo', 4),
        { id: 'test', source: url, name: 'test', installs: 2 },
        {
          id: 'vercel.com/deploy-to-vercel',
          source: 'vercel.com',
          name: 'deploy-to-vercel',
          installs: 1,
        },
        { id: 'review', source: `${url}#overview`, name: 'Review %20', installs: 1 },
      ],
    });
    vi.stubEnv('DISABLE_TELEMETRY', '1');
    vi.stubEnv('SKILLS_API_URL', 'https://skills.sh');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runFind(['test']);

    const output = stripVTControlCharacters(log.mock.calls.flat().join('\n'));
    const args = Array.from(output.matchAll(/^(\S+) \d+ installs?$/gm), (match) => match[1]!);
    expect(args).toEqual([
      'owner/repo@demo',
      'https://registry.example/catalog#@test',
      'https://vercel.com#@deploy-to-vercel',
      'https://registry.example/catalog#@Review%20%2520',
    ]);
    expect(args.map(parser.parseAddSource)).toMatchObject([
      { skillFilter: 'demo' },
      { type: 'well-known', url, skillFilter: 'test' },
      { type: 'well-known', url: 'https://vercel.com', skillFilter: 'deploy-to-vercel' },
      { type: 'well-known', url, skillFilter: 'Review %20' },
    ]);
  });

  it('uses the repository portion of the slug when a search result has no source', async () => {
    stubSearch({ 'webapp-testing': [{ ...skill('webapp-testing'), source: '' }] });
    vi.stubEnv('DISABLE_TELEMETRY', '1');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runFind(['webapp-testing']);

    const output = log.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(output).toContain('owner/repo@webapp-testing');
    expect(output).not.toContain('owner/repo/webapp-testing@webapp-testing');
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

it('installs an interactive search result from its repository when source is absent', async () => {
  const { stdin } = mockTerminal();
  const runAdd = vi.spyOn(add, 'runAdd').mockResolvedValue(undefined);
  vi.spyOn(parser, 'isRepoPrivate').mockResolvedValue(false);
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValue(
        Response.json({ skills: [{ id: 'owner/repo/testing', name: 'testing', installs: 1 }] })
      )
  );

  const prompt = runFind([]);
  try {
    await vi.advanceTimersByTimeAsync(0);
    stdin.write('testing');
    await vi.advanceTimersByTimeAsync(300);
    stdin.emit('keypress', '\r', { name: 'return', sequence: '\r' });
    await prompt;
    expect(runAdd).toHaveBeenCalledWith(
      ['owner/repo'],
      expect.objectContaining({ skill: ['testing'] })
    );
  } finally {
    stdin.emit('keypress', '', { name: 'escape', sequence: '\x1b' });
    await prompt;
    stdin.destroy();
  }
});

async function startPrompt(query: string) {
  const { stdin, write, log } = mockTerminal();
  const prompt = runFind([]);
  await vi.advanceTimersByTimeAsync(0);
  stdin.write(query);

  async function cancel(name: 'escape' | 'c') {
    stdin.emit('keypress', '', { name, ctrl: name === 'c' });
    await prompt;
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Search cancelled'));
    expect(stdin.listenerCount('keypress')).toBe(0);
    stdin.destroy();
    write.mockClear();
  }
  return { cancel, write };
}

it('cancels the debounce before a search starts', async () => {
  const fetchMock = vi.fn().mockResolvedValue(Response.json({ skills: [] }));
  vi.stubGlobal('fetch', fetchMock);
  const { cancel, write } = await startPrompt('re');
  expect(write).toHaveBeenCalledWith(expect.stringContaining('Searching…'));
  await cancel('c');
  await vi.advanceTimersByTimeAsync(250);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

it.each([
  ['re', 'failure', 1],
  ['re act', 'success', 1],
  ['re act', 'success', 3],
] as const)(
  'closes "%s" before late %s after starting %i request(s)',
  async (query, outcome, count) => {
    // Ignore abort so the response can still reach the closed prompt.
    const pending = Promise.withResolvers<void>();
    const fetchMock = vi.fn<typeof fetch>(async () => {
      await pending.promise;
      return Response.json({
        skills: [{ id: 'owner/repo/react', name: 'react', source: 'owner/repo', installs: 1 }],
      });
    });
    if (count === 3) fetchMock.mockResolvedValueOnce(Response.json({ skills: [] }));
    vi.stubGlobal('fetch', fetchMock);
    const { cancel, write } = await startPrompt(query);
    await vi.advanceTimersByTimeAsync(250);
    expect(fetchMock).toHaveBeenCalledTimes(count);
    const signals = fetchMock.mock.calls.map(([, options]) => options?.signal);
    await cancel('escape');
    for (const signal of signals) expect.soft(signal?.aborted).toBe(true);
    if (outcome === 'failure') pending.reject(new Error('search failed'));
    else pending.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(write).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(count);
  }
);

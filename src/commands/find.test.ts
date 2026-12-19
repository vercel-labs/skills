import { PassThrough } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as detectAgent from '../agents/detect.ts';
import * as parser from '../sources/parser.ts';
import * as add from './add/add.ts';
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

const demos = Array.from({ length: 10 }, (_, i) => `demo${i + 1}`);

async function startWindowPrompt(query: string, names = demos) {
  vi.useFakeTimers();
  vi.stubEnv('DISABLE_TELEMETRY', '1');
  vi.spyOn(detectAgent, 'isRunningInAgent').mockResolvedValue(false);
  vi.spyOn(parser, 'isRepoPrivate').mockResolvedValue(false);
  const runAdd = vi.spyOn(add, 'runAdd').mockResolvedValue(undefined);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(stdin as unknown as typeof process.stdin);
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      skills: names.map((name) => ({ id: `a/b/${name}`, name, source: 'a/b', installs: 1 })),
    }),
  });
  vi.stubGlobal('fetch', fetchMock);

  function press(name: string, ctrl = false) {
    write.mockClear();
    stdin.emit('keypress', name, { name, sequence: name, ctrl });
  }

  function frame() {
    return stripVTControlCharacters(write.mock.calls.at(-1)![0].toString());
  }

  const prompt = runFind([]);
  await vi.advanceTimersByTimeAsync(0);
  for (const name of query) press(name);
  await vi.advanceTimersByTimeAsync(300);
  expect(new URL(fetchMock.mock.calls[0]![0]).searchParams.get('q')).toBe(query);

  async function finish(key: 'return' | 'escape') {
    press(key);
    await prompt;
    expect(stdin.listenerCount('keypress')).toBe(0);
    expect(stdin.setRawMode).toHaveBeenLastCalledWith(false);
    expect(stdin.isPaused()).toBe(true);
    expect(write).toHaveBeenCalledWith('\x1b[?25h');
  }

  return { press, frame, finish, fetchMock, runAdd, log };
}

it('keeps one selection visible while navigating past eight rows and back', async () => {
  const { press, frame, finish, fetchMock } = await startWindowPrompt('de');

  function checkFrame(selected: number) {
    const output = frame();
    const start = Math.max(0, selected - 8);
    expect(output.match(/demo\d+/g)).toEqual(demos.slice(start, start + 8));
    expect(output.match(/> \S+/g)).toEqual([`> demo${selected}`]);
  }

  checkFrame(1);
  press('up');
  checkFrame(1);
  for (let i = 2; i <= 10; i++) {
    press('down');
    checkFrame(i);
  }
  press('down');
  checkFrame(10);
  press('up');
  checkFrame(9);
  press('up');
  checkFrame(8);
  expect(fetchMock).toHaveBeenCalledTimes(1);

  press('n', true);
  checkFrame(9);
  press('p', true);
  checkFrame(8);
  press('down');
  press('m');
  checkFrame(9);
  expect(frame().split('\n')[2]).toContain('demo2 a/b 1 install …');
  await vi.advanceTimersByTimeAsync(300);
  expect(new URL(fetchMock.mock.calls[1]![0]).searchParams.get('q')).toBe('dem');
  checkFrame(1);
  await finish('escape');
});

it('installs the highlighted ninth result on Enter', async () => {
  const { press, frame, finish, runAdd, fetchMock } = await startWindowPrompt('de');
  for (let i = 1; i < 9; i++) press('down');
  const highlighted = frame().match(/> (\S+)/)?.[1];
  await finish('return');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(runAdd).toHaveBeenCalledWith(['a/b'], expect.objectContaining({ skill: ['demo9'] }));
  expect(highlighted).toBe(runAdd.mock.calls[0]![1]?.skill?.[0]);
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

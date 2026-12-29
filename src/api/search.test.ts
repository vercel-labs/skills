import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { diagnostics, searchSkills } from '../index.ts';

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

  it('derives the repository from the slug when source is omitted', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ skills: [{ id: 'owner/repo/testing', name: 'testing' }] })
    );

    const { skills } = await searchSkills('testing');

    expect(skills).toEqual([
      {
        name: 'testing',
        source: 'owner/repo@testing',
        match: 'exact',
        url: 'https://skills.sh/owner/repo/testing',
      },
    ]);
  });

  it('keeps distinct partial matches without slugs and skips repeated results', async () => {
    const exact = { id: '', source: 'demo/ui', name: 'react-testing' };
    const first = { id: '', source: 'demo/ui', name: 'testing' };
    const second = { id: '', source: 'demo/web', name: 'testing' };
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ skills: [exact] }))
      .mockResolvedValueOnce(Response.json({ skills: [exact, first, second] }))
      .mockResolvedValueOnce(Response.json({ skills: [first] }));

    const { skills } = await searchSkills('react testing');

    expect(skills).toEqual([
      { name: 'react-testing', source: 'demo/ui@react-testing', match: 'exact' },
      { name: 'testing', source: 'demo/ui@testing', match: 'partial' },
      { name: 'testing', source: 'demo/web@testing', match: 'partial' },
    ]);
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
    const requestSignal = fetch.mock.calls[0]?.[1]?.signal;
    expect(requestSignal?.aborted).toBe(false);
    controller.abort();
    expect(requestSignal?.reason).toBe(controller.signal.reason);
    await expect(search).rejects.toBe(controller.signal.reason);
  });

  it.each([
    ['before the headers', false, undefined],
    ['partway through the body', true, new AbortController().signal],
  ])('times out when the server stalls %s', async (_, sendsHeaders, signal) => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => timeout(ms / 100));
    const server = createServer((_request, response) => {
      if (sendsHeaders) response.writeHead(200).write('{"skills":[');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    vi.stubEnv('SKILLS_API_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}`);

    try {
      const error = await searchSkills('next', { signal }).catch((reason) => reason);
      expect(diagnostics.SKILLS_SEARCH_FAILED.is(error)).toBe(true);
      expect(error.cause).toMatchObject({ name: 'TimeoutError' });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('keeps exact and completed fallback results when another fallback times out', async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const deadline = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(200));
    const seen: string[] = [];
    const server = createServer((request, response) => {
      const term = new URL(request.url!, 'http://localhost').searchParams.get('q')!;
      seen.push(term);
      const name = term === 'alpha beta' ? 'exact' : term === 'beta' ? 'partial' : 'late';
      const body = JSON.stringify({
        skills: [{ id: `owner/repo/${name}`, name, source: 'owner/repo', installs: 1 }],
      });
      if (name === 'late') {
        const timer = setTimeout(() => response.end(body), 900);
        response.once('close', () => clearTimeout(timer));
      } else {
        response.end(body);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    vi.stubEnv('SKILLS_API_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}`);

    try {
      const { skills } = await searchSkills('alpha beta');
      expect(skills.map(({ name, match }) => [name, match])).toEqual([
        ['exact', 'exact'],
        ['partial', 'partial'],
      ]);
      expect(seen.sort()).toEqual(['alpha', 'alpha beta', 'beta']);
      expect(deadline).toHaveBeenCalledTimes(3);
      expect(deadline).toHaveBeenNthCalledWith(1, 10_000);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('preserves caller cancellation while fallback requests are in flight', async () => {
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(new AbortController().signal);
    const controller = new AbortController();
    const reason = new Error('Cancel fallback requests');
    const seen: string[] = [];
    const server = createServer((request, response) => {
      const term = new URL(request.url!, 'http://localhost').searchParams.get('q')!;
      seen.push(term);
      if (term === 'alpha beta') {
        response.end(JSON.stringify({ skills: [] }));
      } else if (seen.length === 3) {
        controller.abort(reason);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    vi.stubEnv('SKILLS_API_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}`);

    try {
      await expect(searchSkills('alpha beta', { signal: controller.signal })).rejects.toBe(reason);
      expect(seen.sort()).toEqual(['alpha', 'alpha beta', 'beta']);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

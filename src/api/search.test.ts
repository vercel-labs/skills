import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runFind } from '../commands/find.ts';
import { installSkills, searchSkills } from '../index.ts';
import { parseSource } from '../sources/parser.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const hit = (name: string, installs = 1) => ({
  id: 'vercel/next.js/' + name,
  source: 'vercel/next.js',
  name,
  installs,
});

describe('searchSkills', () => {
  it('matches the CLI ranking, sends the owner filter to every request, and freezes the hits', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const query = new URL(String(input)).searchParams.get('q');
      const skills =
        query === 'next bundle' ? [hit('exact')] : query === 'bundle' ? [hit('partial', 10)] : [];
      return Response.json({ skills });
    });
    vi.stubEnv('DISABLE_TELEMETRY', '1');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await searchSkills('next bundle', { owner: ' Vercel ', limit: 2 });

    expect(log).not.toHaveBeenCalled();
    expect(result.skills).toEqual([
      {
        name: 'exact',
        source: 'https://github.com/vercel/next.js.git#@exact',
        installs: 1,
        url: 'https://skills.sh/vercel/next.js/exact',
      },
      {
        name: 'partial',
        source: 'https://github.com/vercel/next.js.git#@partial',
        installs: 10,
        url: 'https://skills.sh/vercel/next.js/partial',
      },
    ]);
    expect(
      fetch.mock.calls.map(([input]) => new URL(String(input)).searchParams.get('owner'))
    ).toEqual(['vercel', 'vercel', 'vercel']);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.skills)).toBe(true);
    expect(result.skills.every(Object.isFrozen)).toBe(true);

    await runFind(['next', 'bundle', '--owner', 'vercel']);
    const output = log.mock.calls.flat().join('\n');
    const printedNames = [...output.matchAll(/vercel\/next\.js@(exact|partial)/g)].map(
      ([, name]) => name
    );
    expect(printedNames).toEqual(result.skills.map(({ name }) => name));
  });

  it.each([
    { name: 'next-bundle-optimizer', source: 'vercel/next.js' },
    { name: 'v1.2.3', source: undefined },
  ])('resolves $name on GitHub.com under GH_HOST', async ({ name, source }) => {
    vi.stubEnv('GH_HOST', 'github.example.com');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ skills: [{ ...hit(name), source }] })
    );

    const { skills } = await searchSkills('next');

    expect(parseSource(skills[0]!.source)).toEqual({
      type: 'github',
      url: 'https://github.com/vercel/next.js.git',
      skillFilter: name,
    });
  });

  it('installs only the skill selected by a well-known search hit', async () => {
    const origin = 'https://docs.example.com';
    const indexUrl = `${origin}/.well-known/agent-skills/index.json`;
    const names = ['selected', 'other'];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (new URL(url).pathname === '/api/search') {
        return Response.json({
          skills: [
            {
              id: 'docs.example.com/selected',
              source: 'docs.example.com',
              name: 'selected',
              installs: 1,
            },
          ],
        });
      }
      if (url === indexUrl) {
        return Response.json({
          skills: names.map((name) => ({ name, description: name, files: ['SKILL.md'] })),
        });
      }
      for (const name of names) {
        if (url === `${origin}/.well-known/agent-skills/${name}/SKILL.md`) {
          return new Response(`---\nname: ${name}\ndescription: ${name}\n---\n# ${name}\n`);
        }
      }
      return new Response(null, { status: 404 });
    });

    const cwd = await mkdtemp(join(tmpdir(), 'skills-search-'));
    try {
      const { skills } = await searchSkills('selected');
      await installSkills(skills[0]!.source, {
        cwd,
        agents: ['universal'],
        mode: 'copy',
        lockfile: false,
        telemetry: false,
      });
      await expect(readdir(join(cwd, '.agents', 'skills'))).resolves.toEqual(['selected']);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('applies the default and explicit limits after ranking', async () => {
    const skills = Array.from({ length: 12 }, (_, index) => hit('skill-' + index, index + 1));
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ skills }));

    const defaults = await searchSkills('next');
    const limited = await searchSkills('next', { limit: 2 });
    expect(defaults.skills.map(({ name }) => name)).toEqual(
      skills.slice(0, 10).map(({ name }) => name)
    );
    expect(limited.skills).toEqual(defaults.skills.slice(0, 2));
  });

  it('leaves out installs and url when skills.sh does not report them', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ skills: [{ id: '', source: 'vercel/next.js', name: 'bare' }] })
    );

    const { skills } = await searchSkills('bare');

    expect(skills).toEqual([
      { name: 'bare', source: 'https://github.com/vercel/next.js.git#@bare' },
    ]);
    expect(Object.keys(skills[0]!)).toEqual(['name', 'source']);
  });

  it('rejects invalid inputs without fetching', async () => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => Response.json({ skills: [] }));
    await expect(searchSkills(' ')).rejects.toMatchObject({ code: 'SKILLS_INVALID_OPTION_VALUE' });
    await expect(searchSkills('next', { owner: 'owner/repo' })).rejects.toMatchObject({
      code: 'SKILLS_INVALID_OPTION_VALUE',
    });
    await expect(searchSkills('next', { limit: 0 })).rejects.toMatchObject({
      code: 'SKILLS_INVALID_OPTION_VALUE',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reports a failed search separately from an empty result', async () => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 503 }));
    await expect(searchSkills('next')).rejects.toMatchObject({ code: 'SKILLS_SEARCH_FAILED' });
    fetch.mockResolvedValue(Response.json({ skills: [] }));
    await expect(searchSkills('next')).resolves.toEqual({ skills: [] });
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

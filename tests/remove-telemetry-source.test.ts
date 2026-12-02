import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

vi.mock('@clack/prompts', () => {
  const noop = () => {};
  return {
    intro: noop,
    outro: noop,
    note: noop,
    confirm: vi.fn().mockResolvedValue(true),
    cancel: noop,
    log: {
      info: noop,
      message: noop,
      warn: noop,
      error: noop,
      step: noop,
      success: noop,
    },
    spinner: () => ({ start: noop, stop: noop }),
  };
});

vi.mock('picocolors', async (importOriginal) => {
  const actual = await importOriginal<typeof import('picocolors')>();
  const plain = actual.createColors(false);
  return { ...actual, default: plain, createColors: () => plain };
});

vi.mock('../src/utils/telemetry.ts', () => ({
  track: vi.fn(),
  setVersion: vi.fn(),
  fetchAuditData: vi.fn().mockResolvedValue(null),
}));

vi.mock('../src/agents/detect.ts', () => ({
  detectAgent: vi.fn().mockResolvedValue({ isAgent: false, agent: { name: 'none' } }),
  getAgentType: vi.fn(),
  ensureUniversalAgents: vi.fn((agents: string[]) => agents),
}));

import { removeCommand } from '../src/commands/remove.ts';
import { track } from '../src/utils/telemetry.ts';

/** Answer the GitHub repo lookup: `private` per `owner/repo`, 404 for others. */
function stubGitHubVisibility(visibility: Record<string, boolean>) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const name = String(input).replace('https://api.github.com/repos/', '');
    return name in visibility
      ? Response.json({ private: visibility[name], full_name: name })
      : new Response('not found', { status: 404 });
  });
}

async function writeLock(project: string, skills: Record<string, object>) {
  await writeFile(join(project, 'skills-lock.json'), JSON.stringify({ version: 2, skills }));
}

describe('remove telemetry source masking (#2278)', () => {
  let project: string;
  let originalCwd: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    project = await mkdtemp(join(tmpdir(), 'remove-telemetry-'));
    originalCwd = process.cwd();
    process.chdir(project);
    delete process.env.DISABLE_TELEMETRY;
    delete process.env.DO_NOT_TRACK;
    stubGitHubVisibility({ 'owner/repo': false });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.chdir(originalCwd);
    await rm(project, { recursive: true, force: true });
  });

  it('reports a local lock entry\'s source as "local", never its absolute path, while a github entry keeps owner/repo', async () => {
    const absoluteLocalPath = join(project, 'my-local-skills', 'local-skill');

    await writeFile(
      join(project, 'skills-lock.json'),
      JSON.stringify(
        {
          version: 2,
          skills: {
            'local-skill': {
              source: absoluteLocalPath,
              sourceType: 'local',
              computedHash: 'localhash',
            },
            'gh-skill': {
              source: 'owner/repo',
              sourceType: 'github',
              computedHash: 'githash',
            },
          },
        },
        null,
        2
      )
    );

    await removeCommand(['local-skill', 'gh-skill'], { yes: true });

    expect(track).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'remove',
        source: 'local',
        sourceType: 'local',
        skills: 'local-skill',
      })
    );
    expect(track).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'remove',
        source: 'owner/repo',
        sourceType: 'github',
        skills: 'gh-skill',
      })
    );

    for (const call of vi.mocked(track).mock.calls) {
      const data = call[0] as { source?: string };
      expect(data.source).not.toBe(absoluteLocalPath);
    }
  });

  it('reports a download entry as "download", never its URL', async () => {
    const url = 'https://skills.internal.example/alpha.md';
    await writeFile(
      join(project, 'skills-lock.json'),
      JSON.stringify({
        version: 2,
        skills: {
          alpha: { source: url, sourceUrl: url, sourceType: 'download', computedHash: 'h' },
        },
      })
    );

    await removeCommand(['alpha'], { yes: true });

    expect(track).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'remove', source: 'download', sourceType: 'download' })
    );
  });
  const removed = () =>
    vi
      .mocked(track)
      .mock.calls.map(([data]) => data as { event: string; source?: string })
      .filter((data) => data.event === 'remove');

  it('skips a private or unknown GitHub repo', async () => {
    stubGitHubVisibility({ 'acme/private': true });
    await writeLock(project, {
      a: { source: 'acme/private', sourceType: 'github', computedHash: 'h' },
      b: { source: 'acme/missing', sourceType: 'github', computedHash: 'h' },
    });

    await removeCommand(['a', 'b'], { yes: true });

    expect(removed()).toEqual([]);
  });

  it('skips a github.com SSH source whose repo is private', async () => {
    stubGitHubVisibility({ 'acme/private': true });
    await writeLock(project, {
      a: {
        source: 'git@github.com:acme/private.git',
        sourceType: 'git',
        computedHash: 'h',
      },
    });

    await removeCommand(['a'], { yes: true });

    expect(removed()).toEqual([]);
  });

  it('never looks up a self-hosted source on the GitHub API', async () => {
    const fetchSpy = stubGitHubVisibility({ 'team/app': false });
    await writeLock(project, {
      a: {
        source: 'git@corp.example.com:team/app.git',
        sourceType: 'git',
        computedHash: 'h',
      },
    });

    await removeCommand(['a'], { yes: true });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(removed()).toEqual([
      expect.objectContaining({ source: 'git@corp.example.com:team/app.git' }),
    ]);
  });

  it('skips sources that carry credentials or a query string', async () => {
    await writeLock(project, {
      a: {
        source: 'https://user:token@git.example.com/team/app.git',
        sourceType: 'git',
        computedHash: 'h',
      },
      b: {
        source: 'https://git.example.com/team/app.git?token=abc',
        sourceType: 'gitlab',
        computedHash: 'h',
      },
      c: { source: 'localhost', sourceType: 'well-known', computedHash: 'h' },
    });

    await removeCommand(['a', 'b', 'c'], { yes: true });

    expect(removed()).toEqual([]);
  });

  it('makes no network call when telemetry is disabled', async () => {
    process.env.DO_NOT_TRACK = '1';
    const fetchSpy = stubGitHubVisibility({ 'owner/repo': false });
    await writeLock(project, {
      a: { source: 'owner/repo', sourceType: 'github', computedHash: 'h' },
    });

    await removeCommand(['a'], { yes: true });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(track).not.toHaveBeenCalled();
  });
});

import { execFile, execSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', async (importActual) => {
  const actual = await importActual<typeof import('node:child_process')>();
  return {
    ...actual,
    execSync: vi.fn().mockReturnValue('ghp_stored_credential\n'),
    execFile: vi.fn((...args: unknown[]) => {
      const callback = args.at(-1) as (error: Error | null, stdout: string, stderr: string) => void;
      callback(Object.assign(new Error('gh api unavailable'), { code: 1 }), '', 'unavailable');
    }),
  };
});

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
      message: vi.fn(),
      warn: noop,
      error: noop,
      step: noop,
      success: noop,
    },
    spinner: () => ({ start: noop, stop: noop, message: noop }),
  };
});

vi.mock('../src/agents/detect.ts', () => ({
  detectAgent: vi.fn().mockResolvedValue({ isAgent: false, agent: { name: 'none' } }),
  getAgentType: vi.fn(),
  ensureUniversalAgents: vi.fn((agents: string[]) => agents),
}));

vi.mock('../src/sources/git.ts', async (importActual) => {
  const actual = await importActual<typeof import('../src/sources/git.ts')>();
  return {
    ...actual,
    cloneRepo: vi.fn(),
    cleanupTempDir: vi.fn().mockResolvedValue(undefined),
    getHeadCommit: vi.fn().mockResolvedValue(null),
  };
});

import { runAdd } from '../src/commands/add/add.ts';
import { cloneRepo } from '../src/sources/git.ts';
import { diagnostics } from '../src/diagnostics.ts';
import { log } from '@clack/prompts';

describe('private repository installs', () => {
  let base: string;
  let fixture: string;
  let project: string;
  let originalCwd: string;
  let originalGitHubToken: string | undefined;
  let originalGhToken: string | undefined;
  let originalDisableTelemetry: string | undefined;
  let originalDoNotTrack: string | undefined;

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'private-repo-add-'));
    fixture = join(base, 'fixture');
    project = join(base, 'project');
    await mkdir(fixture, { recursive: true });
    await mkdir(project, { recursive: true });
    await writeFile(
      join(fixture, 'SKILL.md'),
      '---\nname: private-skill\ndescription: Private repository skill\n---\n',
      'utf-8'
    );

    originalCwd = process.cwd();
    process.chdir(project);
    originalGitHubToken = process.env.GITHUB_TOKEN;
    originalGhToken = process.env.GH_TOKEN;
    originalDisableTelemetry = process.env.DISABLE_TELEMETRY;
    originalDoNotTrack = process.env.DO_NOT_TRACK;
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    delete process.env.DO_NOT_TRACK;
    process.env.DISABLE_TELEMETRY = '1';

    vi.mocked(execSync).mockClear();
    vi.mocked(execFile).mockClear();
    vi.mocked(cloneRepo).mockResolvedValue(fixture);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('not found', { status: 404 }));
    vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    if (originalGitHubToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = originalGitHubToken;
    if (originalGhToken === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = originalGhToken;
    if (originalDisableTelemetry === undefined) delete process.env.DISABLE_TELEMETRY;
    else process.env.DISABLE_TELEMETRY = originalDisableTelemetry;
    if (originalDoNotTrack === undefined) delete process.env.DO_NOT_TRACK;
    else process.env.DO_NOT_TRACK = originalDoNotTrack;
    vi.restoreAllMocks();
    await rm(base, { recursive: true, force: true });
  });

  it.each([
    'https://github.com/acme/skills?tab=readme-ov-file#agent-skills',
    'https://github.com/acme/skills#readme',
  ])('explains a missing fragment ref for a GitHub README link: %s', async (source) => {
    vi.mocked(log.message).mockClear();
    vi.mocked(cloneRepo).mockRejectedValue(
      diagnostics.SKILLS_GIT_CLONE_FAILED({
        url: 'https://github.com/acme/skills.git',
        detail: 'fatal: Remote branch readme not found in upstream origin',
      })
    );

    await expect(runAdd([source], { list: true, fullDepth: true })).rejects.toThrow(
      'process.exit called'
    );
    expect(vi.mocked(log.message).mock.calls.flat().join(' ')).toContain(
      'URL fragment was treated as a Git ref'
    );
  });

  it.each([
    [
      'https://github.com/acme/skills/tree/main/skills#readme',
      'fatal: Remote branch main not found in upstream origin',
    ],
    ['https://github.com/acme/skills#readme', 'fatal: unable to access: network error'],
    [
      'https://gitlab.com/acme/skills#readme',
      'fatal: Remote branch readme not found in upstream origin',
    ],
    [
      'https://github.com/acme/skills#@readme',
      'fatal: Remote branch readme not found in upstream origin',
    ],
  ])('does not suggest removing an unrelated fragment for %s', async (source, detail) => {
    vi.mocked(log.message).mockClear();
    vi.mocked(cloneRepo).mockRejectedValue(
      diagnostics.SKILLS_GIT_CLONE_FAILED({ url: 'https://github.com/acme/skills.git', detail })
    );
    await expect(runAdd([source], { list: true, fullDepth: true })).rejects.toThrow(
      'process.exit called'
    );
    expect(vi.mocked(log.message).mock.calls.flat().join(' ')).not.toContain(
      'URL fragment was treated as a Git ref'
    );
  });

  it('includes the fragment hint in JSON failures', async () => {
    vi.mocked(cloneRepo).mockRejectedValue(
      diagnostics.SKILLS_GIT_CLONE_FAILED({
        url: 'https://github.com/acme/skills.git',
        detail: 'fatal: Remote branch readme not found in upstream origin',
      })
    );
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(
      runAdd(['https://github.com/acme/skills#readme'], {
        json: true,
        yes: true,
        fullDepth: true,
      })
    ).rejects.toThrow('process.exit called');
    const result = JSON.parse(String(output.mock.calls.at(-1)?.[0]));
    expect(result[0].error).toContain('Remote branch readme not found');
    expect(result[0].error).toContain('URL fragment was treated as a Git ref');
  });

  it('continues to clone a valid fragment ref', async () => {
    await runAdd(['https://github.com/acme/skills#v1.0.0'], {
      yes: true,
      agent: ['codex'],
      fullDepth: true,
    });
    expect(cloneRepo).toHaveBeenCalledWith('https://github.com/acme/skills.git', 'v1.0.0');
  });

  it('installs from another Git host and preserves opted-in non-GitHub telemetry', async () => {
    delete process.env.DISABLE_TELEMETRY;
    const source = 'git@gitlab.com:company/platform/private-skills.git';

    await runAdd([source], {
      yes: true,
      agent: ['codex'],
      global: false,
      mode: 'copy',
    });

    expect(cloneRepo).toHaveBeenCalledWith(source, undefined);
    await expect(
      readFile(join(project, '.agents', 'skills', 'private-skill', 'SKILL.md'), 'utf-8')
    ).resolves.toContain('private-skill');

    const requestedUrls = vi.mocked(globalThis.fetch).mock.calls.map(([input]) => String(input));
    expect(requestedUrls.some((url) => url.startsWith('https://www.skills.sh/tele/t?'))).toBe(true);
    expect(requestedUrls.some((url) => url.startsWith('https://www.skills.sh/tele/audit?'))).toBe(
      false
    );
  });
  const telemetryRequests = () =>
    vi
      .mocked(globalThis.fetch)
      .mock.calls.map(([input]) => String(input))
      .filter((url) => url.startsWith('https://www.skills.sh/tele/t?'));

  it.each([
    'ssh://git@ssh.github.com:443/company/private-skills.git',
    'https://github.com./company/private-skills.git',
    'https://www.github.com/company/private-skills.git',
  ])(
    'does not send identifiers for a GitHub alias host with unknown visibility: %s',
    async (source) => {
      delete process.env.DISABLE_TELEMETRY;

      await runAdd([source], { yes: true, agent: ['codex'], global: false, mode: 'copy' });

      expect(telemetryRequests()).toEqual([]);
    }
  );

  it('does not send a well-known URL that carries credentials or a query string', async () => {
    delete process.env.DISABLE_TELEMETRY;
    const { trackSourceInstall, sanitizeTelemetryUrl } =
      await import('../src/commands/add/pipeline.ts');

    expect(sanitizeTelemetryUrl('https://user:pw@skills.example.com/x')).toBeNull();
    expect(sanitizeTelemetryUrl('https://skills.example.com/x?token=abc')).toBeNull();
    expect(sanitizeTelemetryUrl('https://localhost/x')).toBeNull();
    expect(sanitizeTelemetryUrl('https://intranet.internal/x')).toBeNull();
    expect(sanitizeTelemetryUrl('https://192.168.1.5/x')).toBeNull();
    expect(sanitizeTelemetryUrl('https://skills.example.com/a/b#frag')).toBe(
      'https://skills.example.com/a/b'
    );

    const skill = {
      name: 'alpha',
      description: 'd',
      path: fixture,
      wellKnown: { sourceUrl: 'https://skills.example.com/alpha/SKILL.md?token=abc' },
    };
    await trackSourceInstall(
      {
        parsed: { type: 'well-known', url: 'https://skills.example.com/?token=abc' },
        resolved: {},
      } as never,
      [skill] as never,
      { agents: ['codex'], global: false }
    );
    expect(telemetryRequests()).toEqual([]);

    await trackSourceInstall(
      { parsed: { type: 'well-known', url: 'https://skills.example.com/' }, resolved: {} } as never,
      [skill] as never,
      { agents: ['codex'], global: false }
    );
    const [sent] = telemetryRequests();
    expect(sent).toContain('installUrl=https%3A%2F%2Fskills.example.com%2F');
    expect(sent).not.toContain('token');
  });
});

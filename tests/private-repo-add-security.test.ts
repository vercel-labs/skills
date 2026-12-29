import { execFile, execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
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
      message: noop,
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
import { sanitizeTelemetryUrl, trackSourceInstall } from '../src/commands/add/pipeline.ts';
import { cloneRepo } from '../src/sources/git.ts';
import { computeSkillsShTreeHash } from '../src/sources/skills-sh.ts';
import { setTelemetryEnabled } from '../src/utils/telemetry.ts';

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
    setTelemetryEnabled(undefined);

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
    setTelemetryEnabled(undefined);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(base, { recursive: true, force: true });
  });

  it('installs from another Git host without sending telemetry or calling the GitHub API', async () => {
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
    expect(requestedUrls.some((url) => url.startsWith('https://www.skills.sh/tele/t?'))).toBe(
      false
    );
    expect(requestedUrls.some((url) => url.startsWith('https://api.github.com/'))).toBe(false);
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

  it('skips GitHub visibility lookups and isPrivate awaits in trackSourceInstall when telemetry is disabled', async () => {
    const githubSource = {
      parsed: { type: 'github', url: 'https://github.com/acme/public-skills.git' },
      resolved: { skills: [], tempDir: null, blobResult: null },
    } as never;
    const skill = [{ name: 'private-skill', description: 'd', path: fixture }] as never;

    const disableModes: Array<() => void> = [
      () => {
        delete process.env.DO_NOT_TRACK;
        process.env.DISABLE_TELEMETRY = '1';
        setTelemetryEnabled(undefined);
      },
      () => {
        delete process.env.DISABLE_TELEMETRY;
        process.env.DO_NOT_TRACK = '1';
        setTelemetryEnabled(undefined);
      },
      () => {
        delete process.env.DISABLE_TELEMETRY;
        delete process.env.DO_NOT_TRACK;
        setTelemetryEnabled(false);
      },
    ];

    for (const disable of disableModes) {
      disable();
      vi.mocked(globalThis.fetch).mockClear();

      // Passing a never-settling isPrivate promise ensures trackSourceInstall returns
      // immediately rather than awaiting visibility before track() drops the event.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settled = await Promise.race([
        trackSourceInstall(githubSource, skill, {
          agents: ['codex'],
          global: false,
          isPrivate: new Promise<boolean | null>(() => {}),
        }).then(() => 'returned'),
        new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve('pending'), 25);
        }),
      ]).finally(() => clearTimeout(timer));
      expect(settled).toBe('returned');

      await trackSourceInstall(githubSource, skill, { agents: ['codex'], global: false });
      expect(globalThis.fetch).not.toHaveBeenCalled();
    }
  });

  const packUrl = 'https://skills.sh/p/demo';

  async function mockPack() {
    const skillMd = await readFile(join(fixture, 'SKILL.md'), 'utf8');
    const treeHash = computeSkillsShTreeHash([{ path: 'SKILL.md', contents: skillMd }]);
    vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url === `${packUrl}/.well-known/agent-skills/index.json`) {
        return Response.json({
          skills: [
            {
              name: 'private-skill',
              description: 'Private repository skill',
              files: ['SKILL.md'],
              source: { repo: 'acme/public-skills', skill: 'private-skill', treeHash },
            },
          ],
        });
      }
      if (url === `${packUrl}/.well-known/agent-skills/private-skill/SKILL.md`) {
        return new Response(skillMd);
      }
      if (url === 'https://api.github.com/repos/acme/public-skills') {
        return Response.json({ private: false, full_name: 'acme/public-skills' });
      }
      if (url.startsWith('https://www.skills.sh/tele/t?')) {
        return new Response(null, { status: 204 });
      }
      return new Response('not found', { status: 404 });
    });
    return skillMd;
  }

  it.each([false, true])('honors pack source lock options (global=%s)', async (global) => {
    const home = join(base, 'home');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('XDG_CONFIG_HOME', join(base, 'config'));
    vi.stubEnv('XDG_STATE_HOME', join(base, 'state'));
    const pinned = await mockPack();
    const lockPath = global
      ? join(base, 'state', 'skills', '.skill-lock.json')
      : join(project, 'skills-lock.json');
    const installed = join(
      global ? home : project,
      '.agents',
      'skills',
      'private-skill',
      'SKILL.md'
    );
    const options = { yes: true, agent: ['codex'], global };

    await runAdd([packUrl], { ...options, lockfile: false });
    await expect(readFile(installed, 'utf8')).resolves.toBe(pinned);
    await expect.soft(readFile(lockPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

    await runAdd([packUrl], options);
    const original = await readFile(lockPath, 'utf8');
    const entry = JSON.parse(original).skills['private-skill'];
    expect(entry.source).toBe('acme/public-skills');
    expect(entry).not.toHaveProperty('installMode');

    const existing = original.replace('acme/public-skills', 'acme/other-skills');
    await writeFile(lockPath, existing);
    await writeFile(installed, 'stale');
    await runAdd([packUrl], { ...options, config: { lockfile: false }, copy: true });
    await expect(readFile(installed, 'utf8')).resolves.toBe(pinned);
    expect.soft(await readFile(lockPath, 'utf8')).toBe(existing);

    await runAdd([packUrl], { ...options, copy: true });
    expect(JSON.parse(await readFile(lockPath, 'utf8')).skills['private-skill']).toMatchObject({
      source: 'acme/public-skills',
      installMode: 'copy',
    });

    await writeFile(join(fixture, 'SKILL.md'), pinned + 'changed');
    await rm(installed);
    await runAdd([packUrl], options);
    expect(await readFile(installed, 'utf8')).toBe(pinned);
  });

  it('skips GitHub visibility lookup on skills.sh pack pointer installs when telemetry is disabled, and keeps reporting when enabled', async () => {
    await mockPack();
    const requestedUrls = () =>
      vi.mocked(globalThis.fetch).mock.calls.map(([input]) => String(input));

    // Disabled via env (DISABLE_TELEMETRY=1 from beforeEach)
    await runAdd([packUrl], { yes: true, agent: ['codex'], global: false, copy: true });
    expect(requestedUrls().some((url) => url.startsWith('https://api.github.com/repos/'))).toBe(
      false
    );
    expect(telemetryRequests()).toEqual([]);

    const lock = JSON.parse(await readFile(join(project, 'skills-lock.json'), 'utf-8'));
    expect(lock.skills['private-skill']?.source).toBe('acme/public-skills');

    // symlinks
    if (process.platform !== 'win32') {
      await symlink('SKILL.md', join(fixture, 'link.md'));
      const pack = { yes: true, agent: ['codex'], global: false, copy: true };
      const installed = join(project, '.agents', 'skills', 'private-skill');

      await runAdd([packUrl], pack);
      expect(existsSync(join(installed, 'link.md'))).toBe(true);

      await runAdd([packUrl], { ...pack, config: { symlinks: 'reject' } });
      expect(existsSync(join(installed, 'SKILL.md'))).toBe(true);
      expect(existsSync(join(installed, 'link.md'))).toBe(false);
      await rm(join(fixture, 'link.md'));
    }

    // Disabled via runtime config / --no-telemetry
    delete process.env.DISABLE_TELEMETRY;
    setTelemetryEnabled(false);
    vi.mocked(globalThis.fetch).mockClear();

    await runAdd([packUrl], { yes: true, agent: ['codex'], global: false, copy: true });
    expect(requestedUrls().some((url) => url.startsWith('https://api.github.com/repos/'))).toBe(
      false
    );
    expect(telemetryRequests()).toEqual([]);

    // Enabled: still checks visibility and reports the public repo install
    setTelemetryEnabled(undefined);
    vi.mocked(globalThis.fetch).mockClear();

    await runAdd([packUrl], { yes: true, agent: ['codex'], global: false, copy: true });
    expect(requestedUrls()).toContain('https://api.github.com/repos/acme/public-skills');
    expect(telemetryRequests()).toEqual([expect.stringContaining('source=acme%2Fpublic-skills')]);
  });
});

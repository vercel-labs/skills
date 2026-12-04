import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const { spinnerStart, spinnerStop, spinnerMessage, logMessage } = vi.hoisted(() => ({
  spinnerStart: vi.fn(),
  spinnerStop: vi.fn(),
  spinnerMessage: vi.fn(),
  logMessage: vi.fn(),
}));

vi.mock('@clack/prompts', async (importOriginal) => {
  const prompts = await importOriginal<typeof import('@clack/prompts')>();
  const noop = () => {};
  return {
    intro: noop,
    outro: noop,
    note: noop,
    cancel: noop,
    log: {
      info: noop,
      message: logMessage,
      warn: prompts.log.warn,
      error: noop,
      step: noop,
      success: noop,
    },
    spinner: () => ({ start: spinnerStart, stop: spinnerStop, message: spinnerMessage }),
  };
});

vi.mock('../src/utils/telemetry.ts', () => ({
  track: vi.fn(),
  setVersion: vi.fn(),
  setDetectedAgent: vi.fn(),
  isEnabled: vi.fn(() => false),
}));

vi.mock('../src/security/audit.ts', async (importActual) => ({
  ...(await importActual<typeof import('../src/security/audit.ts')>()),
  fetchAuditData: vi.fn().mockResolvedValue(null),
}));

vi.mock('../src/agents/detect.ts', () => ({
  detectAgent: vi.fn().mockResolvedValue({ isAgent: false, agent: { name: 'none' } }),
  getAgentType: vi.fn(),
}));

vi.mock('../src/sources/parser.ts', async (importActual) => {
  const actual = await importActual<typeof import('../src/sources/parser.ts')>();
  return {
    ...actual,
    isRepoPrivate: vi.fn().mockResolvedValue(false),
    lookupGitHubRepo: vi.fn().mockResolvedValue({ private: false, fullName: null }),
  };
});

vi.mock('../src/sources/git.ts', async (importActual) => {
  const actual = await importActual<typeof import('../src/sources/git.ts')>();
  return {
    ...actual,
    cloneRepo: vi.fn(),
    cleanupTempDir: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock('../src/sources/blob.ts', async (importActual) => {
  const actual = await importActual<typeof import('../src/sources/blob.ts')>();
  return {
    ...actual,
    tryBlobInstall: vi.fn().mockResolvedValue(null),
  };
});

import { runAdd } from '../src/commands/add/add.ts';
import { fetchSources, prepareFetched, releaseSource } from '../src/commands/add/pipeline.ts';
import { cloneRepo } from '../src/sources/git.ts';
import { tryBlobInstall } from '../src/sources/blob.ts';

describe('blob clone fallback output', () => {
  let base: string;
  let fixture: string;
  let project: string;
  let originalCwd: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    base = await mkdtemp(join(tmpdir(), 'blob-fallback-'));
    fixture = join(base, 'fixture');
    project = join(base, 'project');
    await mkdir(join(fixture, 'skill'), { recursive: true });
    await mkdir(project, { recursive: true });
    await writeFile(
      join(fixture, 'skill', 'SKILL.md'),
      '---\nname: fallback-skill\ndescription: Clone fallback fixture\n---\n'
    );
    vi.mocked(cloneRepo).mockResolvedValue(fixture);
    originalCwd = process.cwd();
    process.chdir(project);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    await rm(base, { recursive: true, force: true });
  });

  it('silently falls back to cloning when the blob fast path is unavailable', async () => {
    await runAdd(['remotion-dev/skills'], {
      yes: true,
      agent: ['codex'],
      global: false,
      mode: 'copy',
    });

    expect(tryBlobInstall).toHaveBeenCalled();
    expect(cloneRepo).toHaveBeenCalled();
    expect(spinnerStop).not.toHaveBeenCalledWith('Falling back to clone…');
    expect(spinnerMessage).toHaveBeenCalledWith('Cloning repository…');
    expect(spinnerStop).toHaveBeenCalledWith('Repository cloned');
  });
  it('reports a failed initial source resolution without throwing', async () => {
    vi.mocked(cloneRepo).mockRejectedValueOnce(new Error('clone failed'));
    const [fetched] = await fetchSources([
      { parsed: { type: 'git', url: 'file:///missing.git' }, skills: [] },
    ]);
    expect(fetched?.error).toBe('clone failed');
    await expect(prepareFetched(fetched!, [])).rejects.toThrow('clone failed');
  });

  it.each([false, true])(
    'uses one pinned checkout only when dependencies are required (%s)',
    async (required) => {
      const metadata = required ? { dependencies: 'dependency' } : {};
      const content = `---\nname: fallback-skill\ndescription: Clone content\nmetadata: ${JSON.stringify(metadata)}\n---\n`;
      await writeFile(join(fixture, 'skill', 'SKILL.md'), content);
      await mkdir(join(fixture, 'dependency'));
      await writeFile(
        join(fixture, 'dependency', 'SKILL.md'),
        '---\nname: dependency\ndescription: Sibling skill\n---\n'
      );
      vi.mocked(tryBlobInstall).mockResolvedValueOnce({
        skills: [
          {
            name: 'fallback-skill',
            description: 'Snapshot content',
            path: '/snapshot',
            metadata,
            files: [],
            snapshotHash: 'snapshot',
            repoPath: 'skill/SKILL.md',
          },
        ],
        tree: { sha: 'snapshot', branch: 'main', tree: [] },
      });
      const [fetched] = await fetchSources([
        {
          parsed: {
            type: 'github',
            url: 'https://github.com/vercel/fixture.git',
            subpath: 'skill',
            ref: 'v1',
          },
          skills: ['fallback-skill'],
        },
      ]);
      const prepared = await prepareFetched(fetched!, ['fallback-skill']);
      try {
        if (required) {
          expect(cloneRepo).toHaveBeenCalledExactlyOnceWith(
            'https://github.com/vercel/fixture.git',
            'v1'
          );
          expect(prepared.selected.map((s) => s.name)).toEqual(['dependency', 'fallback-skill']);
          expect(prepared.selected[1]?.rawContent).toBe(content);
          expect(fetched!.resolved!.blobResult).toBeNull();
        } else {
          expect(cloneRepo).not.toHaveBeenCalled();
          expect(fetched!.resolved!.blobResult).not.toBeNull();
        }
      } finally {
        await releaseSource(fetched!);
      }
    }
  );

  it.each([false, true])(
    'installs snapshot glob matches with internal opt-in set to %s',
    async (includeInternal) => {
      vi.stubEnv('INSTALL_INTERNAL_SKILLS', includeInternal ? '1' : '0');
      vi.mocked(tryBlobInstall).mockImplementationOnce(async (_repo, options) => {
        const names = ['fallback-one', 'fallback-two', 'unmatched'];
        if (options?.includeInternal) names.push('fallback-internal');
        return {
          tree: { sha: 'tree', branch: 'main', tree: [] },
          skills: names
            .filter((name) => !options?.skillFilter || name === options.skillFilter)
            .map((name) => ({
              name,
              description: name,
              path: `skills/${name}`,
              repoPath: `skills/${name}/SKILL.md`,
              snapshotHash: 'hash',
              metadata: { internal: name === 'fallback-internal' },
              files: [
                { path: 'SKILL.md', contents: `---\nname: ${name}\ndescription: Snapshot\n---\n` },
              ],
            })),
        };
      });

      try {
        await runAdd(['remotion-dev/skills@fallback-*'], {
          yes: true,
          agent: ['universal'],
          global: false,
          mode: 'copy',
        });
      } finally {
        vi.unstubAllEnvs();
      }

      for (const name of ['fallback-one', 'fallback-two']) {
        await expect(
          readFile(join(project, '.agents', 'skills', name, 'SKILL.md'), 'utf8')
        ).resolves.toContain(`name: ${name}`);
      }
      const internal = readFile(
        join(project, '.agents', 'skills', 'fallback-internal', 'SKILL.md'),
        'utf8'
      );
      if (includeInternal) await expect(internal).resolves.toContain('name: fallback-internal');
      else await expect(internal).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(
        readFile(join(project, '.agents', 'skills', 'unmatched', 'SKILL.md'), 'utf8')
      ).rejects.toMatchObject({ code: 'ENOENT' });
      expect(cloneRepo).not.toHaveBeenCalled();
    }
  );

  describe('when the fast path reports why it failed', () => {
    const report = (reason: 'rate-limited' | 'tree-unavailable') =>
      vi.mocked(tryBlobInstall).mockImplementationOnce(async (_ownerRepo, options) => {
        options?.onFallback?.({ reason });
        return null;
      });

    const add = (extra: { json?: boolean; quiet?: boolean } = {}) =>
      runAdd(['remotion-dev/skills'], {
        yes: true,
        agent: ['codex'],
        global: false,
        mode: 'copy',
        ...extra,
      });

    it('tells the user about a GitHub rate limit and still clones', async () => {
      vi.stubEnv('GITHUB_TOKEN', '');
      vi.stubEnv('GH_TOKEN', '');
      report('rate-limited');

      try {
        await add();
      } finally {
        vi.unstubAllEnvs();
      }

      expect(spinnerStop).toHaveBeenCalledWith(expect.stringContaining('rate limit'));
      expect(logMessage).toHaveBeenCalledWith(expect.stringContaining('GITHUB_TOKEN'));
      expect(spinnerStart).toHaveBeenCalledWith('Cloning repository…');
      expect(cloneRepo).toHaveBeenCalled();
      expect(spinnerStop).toHaveBeenCalledWith('Repository cloned');
    });

    it('preserves the rate limit warning on stderr in quiet mode', async () => {
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      vi.stubEnv('GITHUB_TOKEN', 'ghp_test');
      report('rate-limited');

      try {
        await add({ quiet: true });
        expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join('')).toContain('rate limit');
      } finally {
        stderr.mockRestore();
        vi.unstubAllEnvs();
      }
    });

    it('skips the auth tip when a GitHub token is already set', async () => {
      vi.stubEnv('GITHUB_TOKEN', 'ghp_test');
      report('rate-limited');

      try {
        await add();
      } finally {
        vi.unstubAllEnvs();
      }

      expect(spinnerStop).toHaveBeenCalledWith(expect.stringContaining('rate limit'));
      expect(logMessage).not.toHaveBeenCalledWith(expect.stringContaining('GITHUB_TOKEN'));
      expect(cloneRepo).toHaveBeenCalled();
    });

    it('stays silent when the tree is unavailable for another reason', async () => {
      report('tree-unavailable');

      await add();

      expect(spinnerStop).not.toHaveBeenCalledWith(expect.stringContaining('rate limit'));
      expect(logMessage).not.toHaveBeenCalledWith(expect.stringContaining('GITHUB_TOKEN'));
      expect(spinnerMessage).toHaveBeenCalledWith('Cloning repository…');
      expect(cloneRepo).toHaveBeenCalled();
    });

    describe('--json', () => {
      let log: ReturnType<typeof vi.spyOn>;

      const installedEntry = () => {
        const printed = log.mock.calls.map((call) => String(call[0]));
        const entries = JSON.parse(printed.at(-1)!) as Array<Record<string, unknown>>;
        return entries[0]!;
      };

      beforeEach(() => {
        log = vi.spyOn(console, 'log').mockImplementation(() => {});
      });

      afterEach(() => {
        log.mockRestore();
        process.exitCode = undefined;
      });

      it('records the fallback on the installed entry', async () => {
        report('rate-limited');

        await add({ json: true });

        expect(installedEntry()).toMatchObject({
          status: 'installed',
          fallback: { reason: 'rate-limited' },
        });
      });

      it('leaves fallback out when the fast path gave no reason', async () => {
        await add({ json: true });

        const entry = installedEntry();
        expect(entry).toMatchObject({ status: 'installed' });
        expect(entry).not.toHaveProperty('fallback');
      });
    });
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

vi.mock('@clack/prompts', () => {
  const noop = () => {};
  return {
    log: { info: noop, message: noop, warn: noop, error: noop, step: noop, success: noop },
    spinner: () => ({ start: noop, stop: noop, message: noop }),
  };
});

vi.mock('../src/utils/telemetry.ts', () => ({
  track: vi.fn(),
  setVersion: vi.fn(),
  isEnabled: vi.fn(() => false),
}));

vi.mock('../src/security/audit.ts', async (importActual) => ({
  ...(await importActual<typeof import('../src/security/audit.ts')>()),
  fetchAuditData: vi.fn().mockResolvedValue(null),
}));

// Each "clone" hands back a local fixture after a short delay so overlapping
// clones are observable through the in-flight counter.
vi.mock('../src/sources/git.ts', async (importActual) => ({
  ...(await importActual<typeof import('../src/sources/git.ts')>()),
  cloneRepo: vi.fn(),
  cleanupTempDir: vi.fn().mockResolvedValue(undefined),
  getHeadCommit: vi.fn().mockResolvedValue(null),
  getHeadMetadata: vi.fn().mockResolvedValue(null),
  fetchSubmodules: vi.fn().mockResolvedValue(true),
  listCloneLinks: vi.fn().mockResolvedValue({ submodules: [], symlinks: [] }),
}));

// The suite itself runs in CI, where --frozen-lockfile would otherwise default on
vi.mock('../src/utils/ci.ts', () => ({ isCI: () => false }));

import * as p from '@clack/prompts';
import { fetchSources, releaseSource } from '../src/commands/add/pipeline.ts';
import { runInstallFromLock } from '../src/commands/install.ts';
import { diagnostics, withWarnings } from '../src/diagnostics.ts';
import { cloneRepo, getHeadCommit, getHeadMetadata } from '../src/sources/git.ts';
import { parseSource } from '../src/sources/parser.ts';
import { wellKnownProvider, type WellKnownSkill } from '../src/sources/wellknown.ts';

const SOURCES = {
  alpha: 'https://git.example.com/acme/alpha.git',
  beta: 'https://git.example.com/acme/beta.git',
  wellKnown: 'https://skills.example.com',
};

const wellKnownSkill: WellKnownSkill = {
  name: 'gamma',
  installName: 'gamma',
  description: 'gamma skill',
  content: '---\nname: gamma\ndescription: gamma skill\n---\n',
  sourceUrl: `${SOURCES.wellKnown}/.well-known/agent-skills/gamma/SKILL.md`,
  files: new Map([['SKILL.md', '---\nname: gamma\ndescription: gamma skill\n---\n']]),
  indexEntry: { name: 'gamma', description: 'gamma skill', files: ['SKILL.md'] },
};

describe('skills install fetches sources in parallel', () => {
  let base: string;
  let origCwd: string;

  async function writeFixtureRepo(skill: string): Promise<string> {
    const repo = join(base, `${skill}-repo`);
    await mkdir(join(repo, 'skills', skill), { recursive: true });
    await writeFile(
      join(repo, 'skills', skill, 'SKILL.md'),
      `---\nname: ${skill}\ndescription: ${skill} skill\n---\n`
    );
    return repo;
  }

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'parallel-fetch-'));
    const project = join(base, 'project');
    await mkdir(project, { recursive: true });
    await writeFile(
      join(project, 'skills-lock.json'),
      JSON.stringify({
        version: 2,
        skills: {
          alpha: {
            source: 'acme/alpha',
            sourceUrl: SOURCES.alpha,
            sourceType: 'git',
            computedHash: 'x',
          },
          beta: {
            source: 'acme/beta',
            sourceUrl: SOURCES.beta,
            sourceType: 'git',
            computedHash: 'x',
          },
          gamma: {
            source: 'skills.example.com',
            sourceUrl: SOURCES.wellKnown,
            sourceType: 'well-known',
            computedHash: 'x',
            wellKnownDigest: 'stale',
          },
        },
      })
    );
    vi.spyOn(wellKnownProvider, 'fetchAllSkills').mockResolvedValue([wellKnownSkill]);
    origCwd = process.cwd();
    process.chdir(project);
  });

  afterEach(async () => {
    process.chdir(origCwd);
    await rm(base, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('overlaps clones and still installs every skill', async () => {
    const fixtures = {
      [SOURCES.alpha]: await writeFixtureRepo('alpha'),
      [SOURCES.beta]: await writeFixtureRepo('beta'),
    };
    let inFlight = 0;
    let peak = 0;
    vi.mocked(cloneRepo).mockImplementation(async (url) => {
      peak = Math.max(peak, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight--;
      return fixtures[url]!;
    });

    await runInstallFromLock([]);

    expect(peak).toBe(2);
    for (const skill of ['alpha', 'beta', 'gamma']) {
      await expect(
        readFile(join(process.cwd(), '.agents', 'skills', skill, 'SKILL.md'), 'utf-8')
      ).resolves.toContain(`name: ${skill}`);
    }
  });

  it('records the well-known digest so `update` can track the skill', async () => {
    const fixture = await writeFixtureRepo('alpha');
    vi.mocked(cloneRepo).mockResolvedValue(fixture);

    await runInstallFromLock([]);

    const lock = JSON.parse(await readFile(join(process.cwd(), 'skills-lock.json'), 'utf-8'));
    expect(lock.skills.gamma).toMatchObject({
      source: 'skills.example.com',
      sourceUrl: SOURCES.wellKnown,
      sourceType: 'well-known',
      wellKnownDigest: expect.stringMatching(/^sha256:/),
    });
    expect(lock.skills.gamma.computedHash).not.toBe('x');
  });

  it('restores a named nested skill even when its repository has a root skill', async () => {
    vi.mocked(cloneRepo).mockClear();
    const fixtures = {
      [SOURCES.alpha]: await writeFixtureRepo('alpha'),
      [SOURCES.beta]: await writeFixtureRepo('beta'),
    };
    await writeFile(
      join(fixtures[SOURCES.alpha]!, 'SKILL.md'),
      '---\nname: root-skill\ndescription: Root\n---\n'
    );
    vi.mocked(cloneRepo).mockImplementation(async (url) => fixtures[url]!);

    await runInstallFromLock([]);

    await expect(
      readFile(join(process.cwd(), '.agents', 'skills', 'alpha', 'SKILL.md'), 'utf-8')
    ).resolves.toContain('name: alpha');
    expect(vi.mocked(cloneRepo).mock.calls.filter(([url]) => url === SOURCES.alpha)).toHaveLength(
      1
    );
  });

  it('installs the sources that succeeded when another clone fails', async () => {
    const beta = await writeFixtureRepo('beta');
    vi.mocked(cloneRepo).mockImplementation(async (url) => {
      if (url === SOURCES.alpha) throw new Error('clone failed');
      return beta;
    });

    await runInstallFromLock([]);

    await expect(
      readFile(join(process.cwd(), '.agents', 'skills', 'beta', 'SKILL.md'), 'utf-8')
    ).resolves.toContain('name: beta');
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
  });

  it('verifies a well-known skill against the lock under --frozen-lockfile', async () => {
    const fixture = await writeFixtureRepo('alpha');
    vi.mocked(cloneRepo).mockResolvedValue(fixture);
    const errors = vi.spyOn(p.log, 'error');
    const before = await readFile(join(process.cwd(), 'skills-lock.json'), 'utf-8');

    await runInstallFromLock(['--frozen-lockfile']);

    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    expect(errors.mock.calls.flat().join('\n')).toContain('gamma has changed');
    await expect(readFile(join(process.cwd(), 'skills-lock.json'), 'utf-8')).resolves.toBe(before);
  });

  it('deduplicates commit policy checks across shared clones and reuses the checked SHA', async () => {
    const repo = await writeFixtureRepo('alpha');
    await mkdir(join(repo, 'skills', 'beta'), { recursive: true });
    await writeFile(
      join(repo, 'skills', 'beta', 'SKILL.md'),
      '---\nname: beta\ndescription: beta skill\n---\n'
    );
    const sha = 'a'.repeat(40);
    vi.mocked(cloneRepo).mockClear().mockResolvedValue(repo);
    vi.mocked(getHeadCommit).mockClear();
    vi.mocked(getHeadMetadata)
      .mockClear()
      .mockResolvedValue({ sha, time: Date.parse('2020-01-01T00:00:00Z') });

    const parsed = parseSource(SOURCES.alpha);
    const git = { minimumAge: 60, verifiedOnly: false };
    const warnings: unknown[] = [];
    const fetched = await withWarnings(
      (warning) => warnings.push(warning),
      () =>
        fetchSources([
          { parsed, skills: ['alpha'], git },
          { parsed, skills: ['beta'], git },
        ])
    );

    try {
      expect(fetched).toHaveLength(2);
      expect(fetched.map((item) => item.resolved?.commit)).toEqual([sha, sha]);
      expect(vi.mocked(cloneRepo)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(getHeadMetadata)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(getHeadCommit)).not.toHaveBeenCalled();
      expect(warnings.filter((w) => diagnostics.SKILLS_UNVERIFIED_COMMIT_AGE.is(w))).toHaveLength(
        1
      );
    } finally {
      await Promise.all(fetched.map((item) => releaseSource(item)));
    }
  });
});

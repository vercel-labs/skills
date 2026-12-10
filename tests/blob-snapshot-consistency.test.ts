import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { TreeEntry } from '../src/sources/blob.ts';

// Keep the installer, locks, discovery, blob resolution and update checks real.
vi.mock('@clack/prompts', () => {
  const noop = () => {};
  return {
    intro: noop,
    outro: noop,
    note: noop,
    cancel: noop,
    log: { info: noop, message: noop, warn: noop, error: noop, step: noop, success: noop },
    spinner: () => ({ start: noop, stop: noop, message: noop }),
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
vi.mock('../src/sources/parser.ts', async (importActual) => ({
  ...(await importActual<typeof import('../src/sources/parser.ts')>()),
  isRepoPrivate: vi.fn().mockResolvedValue(false),
}));
vi.mock('../src/sources/git.ts', async (importActual) => ({
  ...(await importActual<typeof import('../src/sources/git.ts')>()),
  cloneRepo: vi.fn(),
  cleanupTempDir: vi.fn().mockResolvedValue(undefined),
}));

const SKILL_MD =
  '---\nname: snapshot-test\ndescription: Snapshot consistency fixture\n---\n# Current\n';
const OLD_SKILL_MD = SKILL_MD.replace('# Current', '# Older');
const PREFIX = 'skills/snapshot-test/';
const SOURCE = 'vercel-labs/snapshot-test';
const REFERENCE = '# Current reference\n';

function blobSha(contents: string): string {
  // Ask Git itself so the fixtures do not share the implementation's hash helper.
  return execFileSync('git', ['hash-object', '--stdin'], {
    cwd: tmpdir(),
    input: contents,
    encoding: 'utf8',
  }).trim();
}

function blob(path: string, contents: string): TreeEntry {
  return { path, type: 'blob', sha: blobSha(contents) };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function mockSnapshot(
  entries: TreeEntry[],
  files: Array<{ path: string; contents: string }>,
  rootHash = 'a'.repeat(40)
) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith('https://api.github.com/repos/')) {
        return jsonResponse({ sha: rootHash, tree: entries });
      }
      if (url.startsWith('https://raw.githubusercontent.com/')) {
        return new Response(SKILL_MD, { status: 200 });
      }
      if (url.startsWith('https://skills.sh/api/download/')) {
        return jsonResponse({ files, hash: 'snapshot-content-hash' });
      }
      throw new Error(`Unexpected HTTP request: ${url}`);
    })
  );
}

describe('snapshot content matches the GitHub tree', () => {
  beforeEach(async () => {
    const { resetRepoTreeAuthState } = await import('../src/sources/blob.ts');
    resetRepoTreeAuthState();
  });

  afterEach(() => vi.unstubAllGlobals());

  it('rejects stale supporting content when SKILL.md is unchanged', async () => {
    mockSnapshot(
      [blob(PREFIX + 'SKILL.md', SKILL_MD), blob(PREFIX + 'reference.md', REFERENCE)],
      [
        { path: 'SKILL.md', contents: SKILL_MD },
        { path: 'reference.md', contents: '# Older reference\n' },
      ]
    );
    const { tryBlobInstall } = await import('../src/sources/blob.ts');
    await expect(tryBlobInstall(SOURCE)).resolves.toBeNull();
  });

  it('rejects files retained by a snapshot after they were deleted upstream', async () => {
    mockSnapshot(
      [blob(PREFIX + 'SKILL.md', SKILL_MD)],
      [
        { path: 'SKILL.md', contents: SKILL_MD },
        { path: 'removed-reference.md', contents: '# Deleted upstream\n' },
      ]
    );
    const { tryBlobInstall } = await import('../src/sources/blob.ts');
    await expect(tryBlobInstall(SOURCE)).resolves.toBeNull();
  });

  it('accepts matching UTF-8 and empty supporting files without cloning', async () => {
    const unicode = '中文说明 🧩\n';
    mockSnapshot(
      [
        blob(PREFIX + 'SKILL.md', SKILL_MD),
        blob(PREFIX + 'reference.md', unicode),
        blob(PREFIX + 'empty.txt', ''),
      ],
      [
        { path: 'SKILL.md', contents: SKILL_MD },
        { path: 'reference.md', contents: unicode },
        { path: 'empty.txt', contents: '' },
      ]
    );
    const { tryBlobInstall } = await import('../src/sources/blob.ts');
    const result = await tryBlobInstall(SOURCE);
    expect(result?.skills[0]?.files).toHaveLength(3);
  });

  it('marks files with Git mode 100755 as executable', async () => {
    mockSnapshot(
      [
        blob(PREFIX + 'SKILL.md', SKILL_MD),
        { ...blob(PREFIX + 'scripts/run.sh', '#!/bin/sh\n'), mode: '100755' },
        { ...blob(PREFIX + 'reference.md', REFERENCE), mode: '100644' },
        { ...blob('other/run.sh', '#!/bin/sh\n'), mode: '100755' },
      ],
      [
        { path: 'SKILL.md', contents: SKILL_MD },
        { path: 'scripts/run.sh', contents: '#!/bin/sh\n' },
        { path: 'reference.md', contents: REFERENCE },
      ]
    );
    const { tryBlobInstall } = await import('../src/sources/blob.ts');
    const result = await tryBlobInstall(SOURCE);
    expect([...(result?.skills[0]?.executables ?? [])]).toEqual(['scripts/run.sh']);
  });

  it('rejects a stale root SKILL.md', async () => {
    mockSnapshot(
      [blob('SKILL.md', SKILL_MD), blob('package.json', '{}')],
      [
        { path: 'SKILL.md', contents: OLD_SKILL_MD },
        { path: 'package.json', contents: '{}' },
      ]
    );
    const { tryBlobInstall } = await import('../src/sources/blob.ts');
    await expect(tryBlobInstall(SOURCE)).resolves.toBeNull();
  });

  it('validates only the installed SKILL.md for a root skill', async () => {
    mockSnapshot(
      [blob('SKILL.md', SKILL_MD), blob('package.json', '{"version":"new"}')],
      [
        { path: 'SKILL.md', contents: SKILL_MD },
        { path: 'package.json', contents: '{"version":"old"}' },
        { path: 'removed-source.ts', contents: 'unrelated old source' },
      ]
    );
    const { tryBlobInstall } = await import('../src/sources/blob.ts');
    const result = await tryBlobInstall(SOURCE);
    expect(result?.skills[0]?.files).toEqual([{ path: 'SKILL.md', contents: SKILL_MD }]);
  });

  it('falls back when a root snapshot contains no SKILL.md', async () => {
    mockSnapshot([blob('SKILL.md', SKILL_MD)], [{ path: 'README.md', contents: '# README' }]);
    const { tryBlobInstall } = await import('../src/sources/blob.ts');
    await expect(tryBlobInstall(SOURCE)).resolves.toBeNull();
  });

  it('does not require excluded files that the clone installer omits', async () => {
    mockSnapshot(
      [
        blob(PREFIX + 'SKILL.md', SKILL_MD),
        blob(PREFIX + 'metadata.json', '{}'),
        blob(PREFIX + '__pycache__/cache.pyc', 'excluded'),
      ],
      [{ path: 'SKILL.md', contents: SKILL_MD }]
    );
    const { tryBlobInstall } = await import('../src/sources/blob.ts');
    await expect(tryBlobInstall(SOURCE)).resolves.not.toBeNull();
  });
});

describe('GitHub snapshot downloads with exclusions', () => {
  let project: string;
  let originalCwd: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    const { resetRepoTreeAuthState } = await import('../src/sources/blob.ts');
    resetRepoTreeAuthState();

    project = await mkdtemp(join(tmpdir(), 'blob-exclusions-'));
    originalCwd = process.cwd();
    process.chdir(project);

    const clone = join(project, 'clone');
    await mkdir(join(clone, 'skills', 'alpha'), { recursive: true });
    await writeFile(
      join(clone, 'skills', 'alpha', 'SKILL.md'),
      SKILL_MD.replace('name: snapshot-test', 'name: alpha')
    );
    await writeFile(join(clone, 'skills', 'alpha', 'reference.md'), '# Clone reference\n');
    const { cloneRepo } = await import('../src/sources/git.ts');
    vi.mocked(cloneRepo).mockResolvedValue(clone);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await rm(project, { recursive: true, force: true });
  });

  function mockCollection({
    unavailableSnapshot,
    literalMetadata,
  }: { unavailableSnapshot?: string; literalMetadata?: 'missing' | 'stale' } = {}): string[] {
    const collection = new Map(
      ['alpha', 'beta', 'gamma', 'corea', 'coreapi'].map((slug) => [
        slug,
        [
          {
            path: 'SKILL.md',
            contents: SKILL_MD.replace(
              'name: snapshot-test',
              'name: ' + (slug === 'coreapi' ? "'core[api]'" : slug)
            ),
          },
          { path: 'reference.md', contents: '# Snapshot reference for ' + slug + '\n' },
        ],
      ])
    );
    const tree = [...collection].flatMap(([slug, files]) =>
      files.map(({ path, contents }) => blob('skills/' + slug + '/' + path, contents))
    );
    const downloads: string[] = [];
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.hostname === 'api.github.com') {
        return jsonResponse({ sha: 'a'.repeat(40), tree, private: false, full_name: SOURCE });
      }
      if (url.hostname === 'raw.githubusercontent.com') {
        const slug = url.pathname.split('/').at(-2)!;
        if (slug === 'coreapi' && literalMetadata) {
          return literalMetadata === 'missing'
            ? new Response(null, { status: 503 })
            : new Response(SKILL_MD);
        }
        return new Response(collection.get(slug)?.[0]?.contents);
      }
      if (url.hostname === 'skills.sh' && url.pathname.startsWith('/api/download/')) {
        const slug = url.pathname.split('/').at(-1)!;
        downloads.push(slug);
        if (slug === unavailableSnapshot) return new Response(null, { status: 404 });
        return jsonResponse({ files: collection.get(slug), hash: 'snapshot-content-hash' });
      }
      throw new Error('Unexpected HTTP request: ' + url);
    });
    return downloads;
  }

  async function add(
    source: string,
    options: { exclude: string[]; skill?: string[]; json?: boolean }
  ) {
    const { runAdd } = await import('../src/commands/add/add.ts');
    await runAdd([source], {
      global: false,
      yes: true,
      agent: ['universal'],
      copy: true,
      ...options,
    });
  }

  it.each([
    { source: SOURCE + '@alpha', skill: undefined, exclude: 'beta', installed: ['alpha'] },
    { source: SOURCE, skill: ['alpha'], exclude: 'beta', installed: ['alpha'] },
    { source: SOURCE + '@a*', skill: undefined, exclude: 'beta', installed: ['alpha'] },
    { source: SOURCE + '@corea', skill: undefined, exclude: 'core[api]', installed: ['corea'] },
    {
      source: SOURCE,
      skill: undefined,
      exclude: '{beta,core*}',
      installed: ['alpha', 'gamma'],
    },
  ])(
    'downloads the selected snapshots for $source --skill $skill --exclude $exclude',
    async ({ source, skill, exclude, installed }) => {
      const downloads = mockCollection({ unavailableSnapshot: 'beta' });
      await add(source, { skill, exclude: [exclude] });

      expect(downloads.sort()).toEqual(installed);
      for (const slug of installed) {
        await expect(
          readFile(join(project, '.agents', 'skills', slug, 'reference.md'), 'utf8')
        ).resolves.toBe('# Snapshot reference for ' + slug + '\n');
      }
    }
  );

  it.each(['missing', 'stale'] as const)(
    'uses the clone when %s metadata could change a literal exclusion into a glob',
    async (literalMetadata) => {
      const downloads = mockCollection({ literalMetadata });
      for (const name of ['corea', 'core[api]']) {
        const dir = join(project, 'clone', 'skills', name);
        await mkdir(dir, { recursive: true });
        await writeFile(
          join(dir, 'SKILL.md'),
          SKILL_MD.replace('name: snapshot-test', `name: '${name}'`)
        );
      }

      await add(SOURCE, { skill: ['alpha', 'corea'], exclude: ['core[api]'] });

      expect(downloads).toEqual([]);
      await expect(
        readFile(join(project, '.agents', 'skills', 'corea', 'SKILL.md'), 'utf8')
      ).resolves.toContain("name: 'corea'");
    }
  );

  it('clones when the selected snapshot is unavailable', async () => {
    const downloads = mockCollection({ unavailableSnapshot: 'alpha' });
    const { cloneRepo } = await import('../src/sources/git.ts');
    await add(SOURCE + '@alpha', { exclude: ['beta'] });

    expect(downloads).toEqual(['alpha']);
    expect(cloneRepo).toHaveBeenCalledOnce();
    await expect(
      readFile(join(project, '.agents', 'skills', 'alpha', 'reference.md'), 'utf8')
    ).resolves.toBe('# Clone reference\n');
  });

  it.each([
    { selector: 'alpha', status: 0, reason: 'Excluded by --exclude' },
    { selector: 'absent', status: 1, reason: 'No matching skill found in source' },
  ])(
    'reports the result for @$selector without downloading snapshots',
    async ({ selector, status, reason }) => {
      const downloads = mockCollection();
      const { cloneRepo } = await import('../src/sources/git.ts');
      const output = vi.spyOn(console, 'log').mockImplementation(() => {});
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
        throw new Error('process.exit called');
      }) as never);
      await expect(
        add(SOURCE + '@' + selector, { exclude: [selector], json: true })
      ).rejects.toThrow('process.exit called');

      expect(exit).toHaveBeenNthCalledWith(1, status);
      expect(JSON.parse(output.mock.calls.at(-1)![0])).toEqual([
        { name: selector, status: 'skipped', reason },
      ]);
      expect(downloads).toEqual([]);
      expect(cloneRepo).toHaveBeenCalledTimes(status);
    }
  );
});

describe('global add and update with a lagging snapshot', () => {
  let base: string;
  let fixture: string;
  let testHome: string;
  let originalCwd: string;
  let rootHash: string;
  let folderHash: string;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    base = await mkdtemp(join(tmpdir(), 'blob-consistency-'));
    fixture = join(base, 'cloned-repo');
    testHome = join(base, 'home');
    await mkdir(join(fixture, PREFIX), { recursive: true });
    await mkdir(testHome, { recursive: true });
    await writeFile(join(fixture, PREFIX, 'SKILL.md'), SKILL_MD);
    await writeFile(join(fixture, PREFIX, 'reference.md'), REFERENCE);
    execFileSync('git', ['init', '--quiet', fixture]);
    execFileSync('git', ['-C', fixture, 'add', '.']);
    execFileSync('git', [
      '-C',
      fixture,
      '-c',
      'user.name=Test Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '--quiet',
      '-m',
      'Current skill fixture',
    ]);
    rootHash = execFileSync('git', ['-C', fixture, 'rev-parse', 'HEAD^{tree}'], {
      encoding: 'utf8',
    }).trim();
    folderHash = execFileSync('git', ['-C', fixture, 'rev-parse', 'HEAD:skills/snapshot-test'], {
      encoding: 'utf8',
    }).trim();
    vi.stubEnv('HOME', testHome);
    vi.stubEnv('USERPROFILE', testHome);
    vi.stubEnv('XDG_CONFIG_HOME', join(testHome, '.config'));
    vi.stubEnv('XDG_STATE_HOME', '');
    originalCwd = process.cwd();
    process.chdir(base);
    const { cloneRepo } = await import('../src/sources/git.ts');
    vi.mocked(cloneRepo).mockResolvedValue(fixture);
    vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('Unexpected process.exit');
    }) as never);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    mockSnapshot(
      [
        { path: 'skills/snapshot-test', type: 'tree', sha: folderHash },
        blob(PREFIX + 'SKILL.md', SKILL_MD),
        blob(PREFIX + 'reference.md', REFERENCE),
      ],
      [
        { path: 'SKILL.md', contents: OLD_SKILL_MD },
        { path: 'reference.md', contents: '# Older reference\n' },
      ],
      rootHash
    );
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(base, { recursive: true, force: true });
  });

  it('installs current clone bytes before recording the current tree and reporting up to date', async () => {
    const { runAdd } = await import('../src/commands/add/add.ts');
    const { runUpdate } = await import('../src/commands/update/update.ts');
    const { readSkillLock } = await import('../src/lock/global.ts');
    const { cloneRepo } = await import('../src/sources/git.ts');
    await runAdd([SOURCE], { global: true, yes: true, agent: ['universal'], mode: 'symlink' });
    const installed = join(testHome, '.agents', 'skills', 'snapshot-test');
    const lock = await readSkillLock();
    expect(lock.skills['snapshot-test']?.skillFolderHash).toBe(folderHash);
    expect(lock.skills['snapshot-test']?.skillPath).toBe(PREFIX + 'SKILL.md');

    // Exercise the real update boundary before checking bytes: the old implementation
    // reports current here even though the installed snapshot still contains old files.
    await runUpdate(['--global', '--yes']);
    expect(vi.mocked(console.log).mock.calls.flat().join('\n')).toContain(
      'All global skills are up to date'
    );
    await expect(readFile(join(installed, 'SKILL.md'), 'utf8')).resolves.toBe(SKILL_MD);
    await expect(readFile(join(installed, 'reference.md'), 'utf8')).resolves.toBe(REFERENCE);
    expect(cloneRepo).toHaveBeenCalledTimes(1);
  });
});

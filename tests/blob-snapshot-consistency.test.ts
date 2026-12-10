import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

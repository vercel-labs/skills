import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Isolate side-effecting UI / network deps so runAdd can run headless in CI.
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
      error: (...a: unknown[]) => console.log('[clack.error]', ...a),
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
  isEnabled: vi.fn(() => false),
}));

vi.mock('../src/security/audit.ts', async (importActual) => ({
  ...(await importActual<typeof import('../src/security/audit.ts')>()),
  fetchAuditData: vi.fn().mockResolvedValue(null),
}));

vi.mock('../src/agents/detect.ts', () => ({
  detectAgent: vi.fn().mockResolvedValue({ isAgent: false, agent: { name: 'none' } }),
  getAgentType: vi.fn(),
  ensureUniversalAgents: vi.fn((x: string[]) => x),
}));

// NOTE: do NOT mock ../src/agents/definitions.ts. installer.installSkillForAgent relies on the
// real `agents` map (e.g. codex.skillsDir / globalSkillsDir); a stubbed map with only
// `displayName` makes getAgentBaseDir() do join(baseDir, undefined) and throws
// "The \"path\" argument must be of type string. Received undefined". We pass
// `agent: ['codex']` to runAdd so the detectInstalledAgents() branch is skipped anyway.

// Keep parseSource/getOwnerRepo real, but stub the GitHub repo lookups
// so the test runs offline.
vi.mock('../src/sources/parser.ts', async (importActual) => {
  const actual = await importActual<typeof import('../src/sources/parser.ts')>();
  return {
    ...actual,
    isRepoPrivate: vi.fn().mockResolvedValue(false),
    lookupGitHubRepo: vi.fn().mockResolvedValue({ private: false, fullName: null }),
  };
});

// Simulate a GitHub clone without touching the network: cloneRepo returns a local
// fixture directory. cleanupTempDir is a no-op so we control teardown ourselves.
vi.mock('../src/sources/git.ts', () => ({
  cloneRepo: vi.fn(),
  cleanupTempDir: vi.fn().mockResolvedValue(undefined),
  getHeadCommit: vi.fn().mockResolvedValue(null),
  fetchSubmodules: vi.fn().mockResolvedValue(true),
  listCloneLinks: vi.fn().mockResolvedValue({ submodules: [], symlinks: [] }),
}));

import { runAdd } from '../src/commands/add/add.ts';
import { cloneRepo } from '../src/sources/git.ts';
import * as installer from '../src/agents/installer.ts';

describe('root-level disk install (issue #1603)', () => {
  let base: string;
  let fixture: string; // a fake cloned repo (SKILL.md at the repo root)
  let project: string; // install target cwd
  let origCwd: string;
  let spy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'root-disk-'));
    fixture = join(base, 'fixture-repo');
    await mkdir(fixture, { recursive: true });
    await writeFile(
      join(fixture, 'SKILL.md'),
      '---\nname: myrootskill\ndescription: root level skill\n---\n',
      'utf-8'
    );
    await mkdir(join(fixture, 'scripts'), { recursive: true });
    await writeFile(join(fixture, 'scripts', 'check-deps.mjs'), 'console.log("x")\n', 'utf-8');
    await mkdir(join(fixture, 'references'), { recursive: true });
    await writeFile(join(fixture, 'references', 'guide.md'), '# guide\n', 'utf-8');

    project = join(base, 'project');
    await mkdir(project, { recursive: true });
    origCwd = process.cwd();
    process.chdir(project);

    // Drive the GitHub-clone code path (tempDir === skill.path) without network.
    vi.mocked(cloneRepo).mockResolvedValue(fixture);

    spy = vi.spyOn(installer, 'installSkillForAgent');
    vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
  });

  afterEach(async () => {
    process.chdir(origCwd);
    await rm(base, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('installs the full directory (scripts/ + references/) for a root-level SKILL.md repo', async () => {
    // A github-style source goes through cloneRepo + discoverSkills(tempDir),
    // where skill.path === tempDir. This is exactly the branch that dropped the
    // supporting files before the fix (see issue #1603).
    await runAdd(['someowner/somerepo'], {
      yes: true,
      agent: ['codex'],
      global: false,
      mode: 'copy',
    });

    // The disk-based install path must be used (not the blob single-file path).
    expect(spy).toHaveBeenCalled();

    const installed = join(project, '.agents', 'skills', 'myrootskill');
    await expect(readFile(join(installed, 'SKILL.md'), 'utf-8')).resolves.toContain('myrootskill');
    // Regression for #1603: supporting files must NOT be dropped.
    await expect(readFile(join(installed, 'scripts', 'check-deps.mjs'), 'utf-8')).resolves.toBe(
      'console.log("x")\n'
    );
    await expect(readFile(join(installed, 'references', 'guide.md'), 'utf-8')).resolves.toBe(
      '# guide\n'
    );
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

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
  isEnabled: vi.fn().mockReturnValue(false),
}));

vi.mock('../src/sources/git.ts', async (importActual) => ({
  ...(await importActual<typeof import('../src/sources/git.ts')>()),
  cloneRepo: vi.fn(),
  cleanupTempDir: vi.fn().mockResolvedValue(undefined),
  getHeadCommit: vi.fn().mockResolvedValue(null),
}));

import { runAdd } from '../src/commands/add/add.ts';
import { fetchSource, installFromSource } from '../src/commands/add/pipeline.ts';
import { runInstallFromLock } from '../src/commands/install.ts';
import { runSync } from '../src/commands/sync.ts';
import { resetRepoTreeAuthState } from '../src/sources/blob.ts';
import { cloneRepo, getHeadCommit } from '../src/sources/git.ts';
import { parseSource } from '../src/sources/parser.ts';
import { computeSkillFileHash, computeSkillFolderHash, readLocalLock } from '../src/lock/local.ts';
import { pinProjectSkillCommits, updateProjectSkills } from '../src/commands/update/update.ts';

const SKILL_MD = '---\nname: example\ndescription: Example skill\n---\n# Example\n';

function blobSha(contents: string): string {
  return createHash('sha1')
    .update(`blob ${Buffer.byteLength(contents, 'utf8')}\0`)
    .update(contents, 'utf8')
    .digest('hex');
}

describe('blob project lock hashes', () => {
  let base: string;
  let repo: string;
  let originalCwd: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    resetRepoTreeAuthState();
    base = await mkdtemp(join(tmpdir(), 'blob-project-lock-'));
    repo = join(base, 'repo');
    const project = join(base, 'project');
    await mkdir(project);
    originalCwd = process.cwd();
    process.chdir(project);
    vi.stubEnv('XDG_STATE_HOME', join(base, 'state'));
    vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
    vi.mocked(cloneRepo).mockResolvedValue(repo);
    vi.mocked(getHeadCommit).mockResolvedValue(null);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(base, { recursive: true, force: true });
  });

  it('restores a root blob install with a frozen sync', async () => {
    await mkdir(repo);
    await writeFile(join(repo, 'SKILL.md'), SKILL_MD);
    await writeFile(join(repo, 'guide.md'), '# Guide\n');
    const computedHash = await computeSkillFileHash(repo);
    const example = {
      source: 'vercel-labs/hash-fixture',
      sourceType: 'github',
      commit: 'a'.repeat(40),
      skillPath: 'SKILL.md',
      via: '.',
      computedHash,
      computedHashScope: 'skill-file',
    };
    await writeFile('skills-lock.json', JSON.stringify({ version: 2, skills: { example } }));
    await writeFile('package.json', JSON.stringify({ skills: ['vercel-labs/hash-fixture'] }));

    await runSync([], { yes: true, agent: ['codex'], frozenLockfile: true });

    expect(await computeSkillFolderHash('.agents/skills/example')).toBe(computedHash);
  });

  it.each([
    { label: 'add at SKILL.md', command: 'add', skillPath: 'SKILL.md' },
    {
      label: 'add --rename at SKILL.md',
      command: 'add',
      skillPath: 'SKILL.md',
      rename: 'renamed-example',
    },
    { label: 'restore at SKILL.md', command: 'restore', skillPath: 'SKILL.md' },
    {
      label: 'add at skills/example/SKILL.md',
      command: 'add',
      skillPath: 'skills/example/SKILL.md',
    },
    {
      label: 'restore at skills/example/SKILL.md',
      command: 'restore',
      skillPath: 'skills/example/SKILL.md',
    },
  ])('keeps $label blob installs unchanged', async ({ command, skillPath, rename }) => {
    const rootSkill = skillPath === 'SKILL.md';
    const installedName = rename ?? 'example';
    const supportingPath = rootSkill ? 'docs/guide.md' : 'skills/example/references/guide.md';
    const files = [
      { path: 'SKILL.md', contents: SKILL_MD },
      { path: rootSkill ? supportingPath : 'references/guide.md', contents: '# Guide\n' },
    ];
    for (const [path, contents] of [
      [skillPath, SKILL_MD],
      [supportingPath, '# Guide\n'],
    ]) {
      await mkdir(dirname(join(repo, path!)), { recursive: true });
      await writeFile(join(repo, path!), contents!, 'utf-8');
    }

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('/git/trees/')) {
          return Response.json({
            sha: 'tree-sha',
            tree: [
              { path: skillPath, type: 'blob', sha: blobSha(SKILL_MD) },
              { path: supportingPath, type: 'blob', sha: blobSha('# Guide\n') },
            ],
          });
        }
        if (url.includes('/commits?')) return Response.json([]);
        if (url.startsWith('https://raw.githubusercontent.com/')) return new Response(SKILL_MD);
        if (url.includes('/api/download/')) return Response.json({ hash: 'server-hash', files });
        throw new Error(`Unexpected request: ${url}`);
      })
    );

    if (command === 'add') {
      await runAdd(['vercel-labs/hash-fixture'], {
        yes: true,
        agent: ['codex'],
        global: false,
        bypassAudit: true,
        ...(rename && { rename }),
      });
    } else {
      const fetched = await fetchSource({
        parsed: parseSource('vercel-labs/hash-fixture'),
        skills: ['example'],
      });
      const result = await installFromSource(fetched, {
        skills: ['example'],
        agents: ['codex'],
      });
      expect(result).toEqual({ installed: ['example'], failed: [] });
    }
    expect(cloneRepo).not.toHaveBeenCalled();

    const entry = (await readLocalLock()).skills[installedName]!;
    expect(entry.skillPath).toBe(skillPath);
    expect(entry.computedHashScope).toBe(rootSkill ? 'skill-file' : undefined);
    if (!rename) {
      expect(entry.computedHash).toBe(
        rootSkill
          ? await computeSkillFileHash(repo)
          : await computeSkillFolderHash(join(repo, 'skills/example'))
      );
    }
    const installedSkillDir = join(process.cwd(), '.agents/skills', installedName);
    expect(entry.computedHash).toBe(await computeSkillFolderHash(installedSkillDir));

    const lock = await readLocalLock();
    for (const flag of ['--frozen-lockfile', '--no-frozen-lockfile']) {
      await rm(installedSkillDir, { recursive: true });
      await runInstallFromLock([flag, '--agent', 'codex']);
      expect(await computeSkillFolderHash(installedSkillDir), flag).toBe(entry.computedHash);
      expect(await readLocalLock(), flag).toEqual(lock);
    }

    const upToDate = { successCount: 0, failCount: 0, foundCount: 1 };
    expect(await updateProjectSkills({ yes: true, bypassAudit: true })).toEqual(upToDate);

    const changedPath = rootSkill ? skillPath : supportingPath;
    const changedContents = rootSkill ? SKILL_MD + '\nChanged\n' : '# Changed\n';
    await writeFile(join(repo, changedPath), changedContents);
    expect(await updateProjectSkills({ yes: true, bypassAudit: true })).toEqual({
      successCount: 1,
      failCount: 0,
      foundCount: 1,
    });
    const installedChanged = rootSkill ? 'SKILL.md' : 'references/guide.md';
    const installedContent = await readFile(join(installedSkillDir, installedChanged), 'utf-8');
    expect(installedContent).toContain(rootSkill ? 'Changed' : changedContents);

    // The reinstall copied the cloned folder, so the lock now tracks that
    // folder and the next update finds nothing to do.
    const updated = (await readLocalLock()).skills[installedName]!;
    expect(updated.computedHashScope).toBeUndefined();
    expect(await updateProjectSkills({ yes: true, bypassAudit: true })).toEqual(upToDate);
  });

  it('pins commits for unpinned root blob installs with skill-file hash scope', async () => {
    const commitSha = 'a'.repeat(40);
    await mkdir(join(repo, 'docs'), { recursive: true });
    await writeFile(join(repo, 'SKILL.md'), SKILL_MD, 'utf-8');
    await writeFile(join(repo, 'docs/guide.md'), '# Guide\n', 'utf-8');
    vi.mocked(getHeadCommit).mockResolvedValue(commitSha);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('/git/trees/')) {
          return Response.json({
            sha: 'tree-sha',
            tree: [
              { path: 'SKILL.md', type: 'blob', sha: blobSha(SKILL_MD) },
              { path: 'docs/guide.md', type: 'blob', sha: blobSha('# Guide\n') },
            ],
          });
        }
        if (url.includes('/commits?')) return Response.json([]);
        if (url.startsWith('https://raw.githubusercontent.com/')) return new Response(SKILL_MD);
        if (url.includes('/api/download/')) {
          return Response.json({
            hash: 'server-hash',
            files: [
              { path: 'SKILL.md', contents: SKILL_MD },
              { path: 'docs/guide.md', contents: '# Guide\n' },
            ],
          });
        }
        throw new Error(`Unexpected request: ${url}`);
      })
    );

    await runAdd(['vercel-labs/hash-fixture'], {
      yes: true,
      agent: ['codex'],
      global: false,
      bypassAudit: true,
    });

    const before = (await readLocalLock()).skills.example!;
    expect(before.computedHashScope).toBe('skill-file');
    expect(before.commit).toBeUndefined();

    expect(await pinProjectSkillCommits(['example'], process.cwd())).toBe(1);
    const after = (await readLocalLock()).skills.example!;
    expect(after.commit).toBe(commitSha);
  });
});

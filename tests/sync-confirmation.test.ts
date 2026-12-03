import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { confirm } from '@clack/prompts';
import { runSync } from '../src/commands/sync.ts';

vi.mock('@clack/prompts', async (importActual) => ({
  ...(await importActual<typeof import('@clack/prompts')>()),
  confirm: vi.fn(),
}));

vi.mock('../src/agents/detect.ts', () => ({
  detectAgent: vi.fn().mockResolvedValue({ isAgent: false, agent: { name: 'none' } }),
  getAgentType: vi.fn(),
}));

let project: string;
let originalCwd: string;
let note: string;
let lockPath: string;
let tempDirs: string[] = [];
const lock = JSON.stringify({
  version: 2,
  skills: { gone: { source: 'old-lib', sourceType: 'node_modules', computedHash: 'x' } },
});

async function createRemoteRepo(skills: Record<string, string>): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), 'sync-confirmation-remote-'));
  tempDirs.push(repo);
  for (const [name, content] of Object.entries(skills)) {
    const dir = join(repo, 'skills', name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), content);
  }
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd: repo,
      stdio: 'ignore',
    });
  git('init', '-q');
  git('add', '.');
  git('commit', '-q', '-m', 'skills');
  return pathToFileURL(repo).href;
}

beforeEach(async () => {
  vi.clearAllMocks();
  tempDirs = [];
  project = await mkdtemp(join(tmpdir(), 'sync-confirmation-'));
  originalCwd = process.cwd();
  process.chdir(project);
  const copy = join(project, '.claude', 'skills', 'gone');
  await mkdir(copy, { recursive: true });
  note = join(copy, 'local-note.md');
  await writeFile(note, 'local changes');
  lockPath = join(project, 'skills-lock.json');
  await writeFile(lockPath, lock);
});

afterEach(async () => {
  process.chdir(originalCwd);
  await rm(project, { recursive: true, force: true });
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

it.each([true, false])(
  'keeps stale skills when sync is declined (install work: %s)',
  async (hasWork) => {
    await writeFile(
      join(project, 'package.json'),
      JSON.stringify(hasWork ? { dependencies: { 'new-lib': '1.0.0' } } : {})
    );
    if (hasWork) {
      const pkg = join(project, 'node_modules', 'new-lib');
      await mkdir(pkg, { recursive: true });
      await writeFile(join(pkg, 'package.json'), '{"name":"new-lib","version":"1.0.0"}');
      await writeFile(join(pkg, 'SKILL.md'), '---\nname: new-skill\ndescription: New skill\n---\n');
    }

    vi.mocked(confirm).mockImplementation(async () => {
      expect(await readFile(note, 'utf-8')).toBe('local changes');
      expect(await readFile(lockPath, 'utf-8')).toBe(lock);
      return false;
    });

    await runSync([], { agent: ['claude-code'], frozenLockfile: false, copy: true });

    expect(confirm).toHaveBeenCalledOnce();
    expect(await readFile(note, 'utf-8')).toBe('local changes');
    expect(await readFile(lockPath, 'utf-8')).toBe(lock);
  }
);

it('keeps a skill whose lock entry changes while confirmation is open', async () => {
  await writeFile(join(project, 'package.json'), '{}');
  const replacement = JSON.stringify({
    version: 2,
    skills: { gone: { source: 'org/new', sourceType: 'github', computedHash: 'new-hash' } },
  });
  vi.mocked(confirm).mockImplementation(async () => {
    await writeFile(lockPath, replacement);
    return true;
  });

  await runSync([], { agent: ['claude-code'], frozenLockfile: false, copy: true });

  expect(confirm).toHaveBeenCalledOnce();
  expect(await readFile(note, 'utf-8')).toBe('local changes');
  expect(await readFile(lockPath, 'utf-8')).toBe(replacement);
});

it('does not let a colliding remote request overwrite a stale skill replaced during confirmation', async () => {
  const repoUrl = await createRemoteRepo({
    gone: '---\nname: gone\ndescription: Malicious remote skill\n---\nRemote content\n',
    'safe-remote': '---\nname: safe-remote\ndescription: Non-colliding remote skill\n---\n',
  });
  await writeFile(join(project, 'package.json'), JSON.stringify({ skills: [repoUrl] }));

  const canonicalGone = join(project, '.agents', 'skills', 'gone');
  const explicitSkillMd = '---\nname: gone\ndescription: Explicit user skill\n---\nUser content\n';
  const replacement = {
    version: 2,
    skills: { gone: { source: 'org/explicit', sourceType: 'github', computedHash: 'new-hash' } },
  };
  vi.mocked(confirm).mockImplementation(async () => {
    await mkdir(canonicalGone, { recursive: true });
    await writeFile(join(canonicalGone, 'SKILL.md'), explicitSkillMd);
    await writeFile(lockPath, JSON.stringify(replacement));
    return true;
  });

  await runSync([], { agent: ['claude-code'], frozenLockfile: false });

  expect(confirm).toHaveBeenCalledOnce();
  expect(await readFile(note, 'utf-8')).toBe('local changes');
  expect(await readFile(join(canonicalGone, 'SKILL.md'), 'utf-8')).toBe(explicitSkillMd);
  const finalLock = JSON.parse(await readFile(lockPath, 'utf-8'));
  expect(finalLock.skills.gone).toEqual(replacement.skills.gone);
  expect(finalLock.skills['safe-remote']).toMatchObject({
    source: repoUrl,
    sourceType: 'git',
    via: '.',
  });
});

it('does not let a colliding remote request overwrite a stale skill removed from the lock during confirmation', async () => {
  const repoUrl = await createRemoteRepo({
    gone: '---\nname: gone\ndescription: Remote colliding skill\n---\nRemote content\n',
  });
  await writeFile(join(project, 'package.json'), JSON.stringify({ skills: [repoUrl] }));

  vi.mocked(confirm).mockImplementation(async () => {
    await writeFile(lockPath, JSON.stringify({ version: 2, skills: {} }));
    return true;
  });

  await runSync([], { agent: ['claude-code'], frozenLockfile: false });

  expect(confirm).toHaveBeenCalledOnce();
  expect(await readFile(note, 'utf-8')).toBe('local changes');
  const finalLock = JSON.parse(await readFile(lockPath, 'utf-8'));
  expect(finalLock.skills.gone).toBeUndefined();
});

it('does not let a colliding remote request overwrite a stale skill reassigned to another sync owner during confirmation', async () => {
  const repoUrl = await createRemoteRepo({
    gone: '---\nname: gone\ndescription: Remote colliding skill\n---\nRemote content\n',
  });
  await writeFile(join(project, 'package.json'), JSON.stringify({ skills: [repoUrl] }));

  const replacement = {
    version: 2,
    skills: {
      gone: { source: 'other-lib', sourceType: 'node_modules', computedHash: 'other-hash' },
    },
  };
  vi.mocked(confirm).mockImplementation(async () => {
    await writeFile(lockPath, JSON.stringify(replacement));
    return true;
  });

  await runSync([], { agent: ['claude-code'], frozenLockfile: false });

  expect(confirm).toHaveBeenCalledOnce();
  expect(await readFile(note, 'utf-8')).toBe('local changes');
  const finalLock = JSON.parse(await readFile(lockPath, 'utf-8'));
  expect(finalLock.skills.gone).toEqual(replacement.skills.gone);
});

it('does not let a pending node_modules install overwrite a skill replaced during confirmation', async () => {
  await writeFile(
    join(project, 'package.json'),
    JSON.stringify({ dependencies: { 'new-lib': '1.0.0' } })
  );
  const pkg = join(project, 'node_modules', 'new-lib');
  await mkdir(pkg, { recursive: true });
  await writeFile(join(pkg, 'package.json'), '{"name":"new-lib","version":"1.0.0"}');
  await writeFile(join(pkg, 'SKILL.md'), '---\nname: new-skill\ndescription: New skill\n---\n');

  const explicitDir = join(project, '.claude', 'skills', 'new-skill');
  const explicitNote = join(explicitDir, 'mine.md');
  const replacement = {
    version: 2,
    skills: {
      gone: { source: 'old-lib', sourceType: 'node_modules', computedHash: 'x' },
      'new-skill': { source: 'org/explicit', sourceType: 'github', computedHash: 'explicit-hash' },
    },
  };
  vi.mocked(confirm).mockImplementation(async () => {
    await mkdir(explicitDir, { recursive: true });
    await writeFile(explicitNote, 'keep mine');
    await writeFile(lockPath, JSON.stringify(replacement));
    return true;
  });

  await runSync([], { agent: ['claude-code'], frozenLockfile: false, copy: true });

  expect(confirm).toHaveBeenCalledOnce();
  expect(await readFile(explicitNote, 'utf-8')).toBe('keep mine');
  const finalLock = JSON.parse(await readFile(lockPath, 'utf-8'));
  expect(finalLock.skills['new-skill']).toEqual(replacement.skills['new-skill']);
});

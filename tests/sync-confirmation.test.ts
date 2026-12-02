import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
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
const lock = JSON.stringify({
  version: 2,
  skills: { gone: { source: 'old-lib', sourceType: 'node_modules', computedHash: 'x' } },
});

beforeEach(async () => {
  vi.clearAllMocks();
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

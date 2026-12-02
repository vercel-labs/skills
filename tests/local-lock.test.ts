import { describe, it, expect } from 'vitest';
import {
  lstat,
  mkdtemp,
  mkdir,
  readdir,
  rm,
  symlink,
  utimes,
  writeFile,
  readFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { installSkills } from '../src/index.ts';
import {
  readLocalLock,
  writeLocalLock,
  addSkillToLocalLock,
  addSkillsToLocalLock,
  removeSkillFromLocalLock,
  computeSkillFolderHash,
  getLocalLockPath,
} from '../src/lock/local.ts';

describe('local-lock', () => {
  describe('getLocalLockPath', () => {
    it('returns skills-lock.json in given directory', () => {
      const result = getLocalLockPath('/some/project');
      expect(result).toBe(join('/some/project', 'skills-lock.json'));
    });

    it('uses cwd when no directory given', () => {
      const result = getLocalLockPath();
      expect(result).toBe(join(process.cwd(), 'skills-lock.json'));
    });
  });

  describe('readLocalLock', () => {
    it('returns empty lock when file does not exist', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        const lock = await readLocalLock(dir);
        expect(lock).toEqual({ version: 2, skills: {} });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('reads a valid lock file', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        const content = {
          version: 2,
          skills: {
            'my-skill': {
              source: 'vercel-labs/skills',
              sourceType: 'github',
              computedHash: 'abc123',
            },
          },
        };
        await writeFile(join(dir, 'skills-lock.json'), JSON.stringify(content), 'utf-8');

        const lock = await readLocalLock(dir);
        expect(lock.version).toBe(2);
        expect(lock.skills['my-skill']).toEqual({
          source: 'vercel-labs/skills',
          sourceType: 'github',
          computedHash: 'abc123',
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('resolves relative local sources from the lock file directory', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        const content = {
          version: 2,
          skills: {
            'my-skill': {
              source: './skills',
              sourceType: 'local',
              computedHash: 'abc123',
            },
          },
        };
        await writeFile(join(dir, 'skills-lock.json'), JSON.stringify(content), 'utf-8');

        const lock = await readLocalLock(dir);

        expect(lock.skills['my-skill']!.source).toBe(join(dir, 'skills'));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('rejects corrupted JSON (merge conflict markers)', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        const conflicted = `{
  "version": 2,
  "skills": {
<<<<<<< HEAD
    "skill-a": { "source": "org/repo-a", "sourceType": "github", "computedHash": "aaa" }
=======
    "skill-b": { "source": "org/repo-b", "sourceType": "github", "computedHash": "bbb" }
>>>>>>> feature-branch
  }
}`;
        await writeFile(join(dir, 'skills-lock.json'), conflicted, 'utf-8');

        await expect(readLocalLock(dir)).rejects.toMatchObject({
          code: 'SKILLS_INVALID_LOCAL_LOCK',
        });
        await expect(readLocalLock(dir)).rejects.toThrow(join(dir, 'skills-lock.json'));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('rejects an invalid structure (missing skills key)', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        await writeFile(join(dir, 'skills-lock.json'), '{"version": 2}', 'utf-8');
        await expect(readLocalLock(dir)).rejects.toMatchObject({
          code: 'SKILLS_INVALID_LOCAL_LOCK',
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('rejects an unknown lock version', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        await writeFile(join(dir, 'skills-lock.json'), '{"version": 99, "skills": {}}', 'utf-8');
        await expect(readLocalLock(dir)).rejects.toThrow('unsupported lock version 99');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  describe('writeLocalLock', () => {
    it('writes sorted JSON with trailing newline', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        await writeLocalLock(
          {
            version: 2,
            skills: {
              'zebra-skill': {
                source: 'org/z',
                sourceType: 'github',
                computedHash: 'zzz',
              },
              'alpha-skill': {
                source: 'org/a',
                sourceType: 'github',
                computedHash: 'aaa',
              },
              'middle-skill': {
                source: 'org/m',
                sourceType: 'github',
                computedHash: 'mmm',
              },
            },
          },
          dir
        );

        const raw = await readFile(join(dir, 'skills-lock.json'), 'utf-8');
        expect(raw.endsWith('\n')).toBe(true);

        const parsed = JSON.parse(raw);
        const keys = Object.keys(parsed.skills);
        expect(keys).toEqual(['alpha-skill', 'middle-skill', 'zebra-skill']);
        expect(Object.keys(parsed.skills['alpha-skill'])).toEqual([
          'computedHash',
          'source',
          'sourceType',
        ]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it.skipIf(process.platform === 'win32')(
      'writes through a symlinked lock instead of replacing the link (#2814)',
      async () => {
        const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
        try {
          const shared = join(dir, 'shared');
          const project = join(dir, 'project');
          await mkdir(shared);
          await mkdir(project);
          const target = join(shared, 'skills-lock.json');
          const linkPath = join(project, 'skills-lock.json');
          await writeFile(target, JSON.stringify({ version: 2, skills: {} }));
          await symlink(target, linkPath);

          await addSkillToLocalLock(
            'demo',
            { source: 'org/demo', sourceType: 'github', computedHash: 'abc' },
            project
          );

          expect((await lstat(linkPath)).isSymbolicLink()).toBe(true);
          expect(JSON.parse(await readFile(target, 'utf-8')).skills).toHaveProperty('demo');
          expect(await readdir(shared)).toEqual(['skills-lock.json']);
          expect(await readdir(project)).toEqual(['skills-lock.json']);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    );
  });

  describe('addSkillToLocalLock', () => {
    it('adds a new skill to an empty lock', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        await addSkillToLocalLock(
          'new-skill',
          { source: 'org/repo', sourceType: 'github', computedHash: 'hash123' },
          dir
        );

        const lock = await readLocalLock(dir);
        expect(lock.skills['new-skill']).toEqual({
          source: 'org/repo',
          sourceType: 'github',
          computedHash: 'hash123',
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('stores absolute local sources relative to the lock file', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        await addSkillToLocalLock(
          'local-skill',
          {
            source: join(dir, 'skills'),
            sourceType: 'local',
            computedHash: 'hash123',
          },
          dir
        );

        const raw = JSON.parse(await readFile(join(dir, 'skills-lock.json'), 'utf-8'));
        expect(raw.skills['local-skill'].source).toBe('./skills');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('keeps hidden local sources recognizable as local paths', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        await addSkillToLocalLock(
          'hidden-skill',
          {
            source: join(dir, '.skills'),
            sourceType: 'local',
            computedHash: 'hash123',
          },
          dir
        );

        const raw = JSON.parse(await readFile(join(dir, 'skills-lock.json'), 'utf-8'));
        expect(raw.skills['hidden-skill'].source).toBe('./.skills');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('updates an existing skill hash', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        await addSkillToLocalLock(
          'my-skill',
          { source: 'org/repo', sourceType: 'github', computedHash: 'old-hash' },
          dir
        );
        await addSkillToLocalLock(
          'my-skill',
          { source: 'org/repo', sourceType: 'github', computedHash: 'new-hash' },
          dir
        );

        const lock = await readLocalLock(dir);
        expect(lock.skills['my-skill']!.computedHash).toBe('new-hash');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('preserves other skills when adding', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        await addSkillToLocalLock(
          'skill-a',
          { source: 'org/a', sourceType: 'github', computedHash: 'aaa' },
          dir
        );
        await addSkillToLocalLock(
          'skill-b',
          { source: 'org/b', sourceType: 'github', computedHash: 'bbb' },
          dir
        );

        const lock = await readLocalLock(dir);
        expect(Object.keys(lock.skills)).toHaveLength(2);
        expect(lock.skills['skill-a']!.computedHash).toBe('aaa');
        expect(lock.skills['skill-b']!.computedHash).toBe('bbb');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('retains all entries when addSkillToLocalLock runs concurrently', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        const names = ['alpha', 'bravo', 'charlie', 'delta'];
        await Promise.all(
          names.map((name) =>
            addSkillToLocalLock(
              name,
              { source: `org/${name}`, sourceType: 'github', computedHash: `hash-${name}` },
              dir
            )
          )
        );

        const lock = JSON.parse(await readFile(join(dir, 'skills-lock.json'), 'utf-8'));
        expect(Object.keys(lock.skills)).toEqual(names);
        expect(await readdir(dir)).toEqual(['skills-lock.json']);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('breaks a lock file left behind by a crashed process', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-stale-test-'));
      try {
        const mutexPath = join(dir, 'skills-lock.json.lock');
        await writeFile(mutexPath, '');
        const old = new Date(Date.now() - 60_000);
        await utimes(mutexPath, old, old);

        const started = Date.now();
        await addSkillToLocalLock(
          'alpha',
          { source: 'org/alpha', sourceType: 'github', computedHash: 'hash-alpha' },
          dir
        );

        expect(Date.now() - started).toBeLessThan(2_000);
        expect((await readLocalLock(dir)).skills.alpha?.source).toBe('org/alpha');
        expect(await readdir(dir)).toEqual(['skills-lock.json']);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('retains all entries across concurrent installSkills calls', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-install-test-'));
      try {
        const cwd = join(dir, 'project');
        await mkdir(cwd);
        const names = ['alpha', 'bravo', 'charlie', 'delta'];
        await Promise.all(
          names.map(async (name) => {
            const source = join(dir, name);
            await mkdir(source);
            await writeFile(
              join(source, 'SKILL.md'),
              `---\nname: ${name}\ndescription: Local test skill\n---\nBody\n`
            );
          })
        );

        const results = await Promise.all(
          names.map((name) =>
            installSkills(join(dir, name), {
              cwd,
              agents: ['codex'],
              mode: 'copy',
              config: { telemetry: false },
            })
          )
        );
        for (const result of results) {
          expect(result.failed).toEqual([]);
        }
        const lock = JSON.parse(await readFile(join(cwd, 'skills-lock.json'), 'utf-8'));
        expect(Object.keys(lock.skills)).toEqual(names);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('retains all entries across concurrent OS processes', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-multiproc-test-'));
      try {
        const names = ['alpha', 'bravo', 'charlie', 'delta'];
        const moduleUrl = pathToFileURL(
          join(import.meta.dirname, '..', 'src', 'lock', 'local.ts')
        ).href;
        await Promise.all(
          names.map(
            (name) =>
              new Promise<void>((resolve, reject) => {
                const script = `import { addSkillToLocalLock } from ${JSON.stringify(moduleUrl)}; await addSkillToLocalLock(${JSON.stringify(name)}, { source: ${JSON.stringify(`org/${name}`)}, sourceType: 'github', computedHash: ${JSON.stringify(`hash-${name}`)} }, ${JSON.stringify(dir)});`;
                const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
                  stdio: 'pipe',
                });
                let stderr = '';
                child.stderr.on('data', (chunk) => {
                  stderr += String(chunk);
                });
                child.on('exit', (code) => {
                  if (code === 0) resolve();
                  else reject(new Error(`child ${name} exited ${code}: ${stderr}`));
                });
                child.on('error', reject);
              })
          )
        );

        const lock = JSON.parse(await readFile(join(dir, 'skills-lock.json'), 'utf-8'));
        expect(Object.keys(lock.skills)).toEqual(names);
        expect(await readdir(dir)).toEqual(['skills-lock.json']);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('stores optional ref when present', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        await addSkillToLocalLock(
          'branch-skill',
          {
            source: 'org/repo',
            ref: 'feature/install',
            sourceType: 'github',
            computedHash: 'hash123',
          },
          dir
        );

        const lock = await readLocalLock(dir);
        expect(lock.skills['branch-skill']).toEqual({
          source: 'org/repo',
          ref: 'feature/install',
          sourceType: 'github',
          computedHash: 'hash123',
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('stores optional sourceUrl for normalized remote sources', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        await addSkillToLocalLock(
          'gitlab-skill',
          {
            source: 'acme/skills',
            sourceUrl: 'https://gitlab.example.com/acme/skills.git',
            sourceType: 'git',
            computedHash: 'hash123',
          },
          dir
        );

        const lock = await readLocalLock(dir);
        expect(lock.skills['gitlab-skill']).toEqual({
          source: 'acme/skills',
          sourceUrl: 'https://gitlab.example.com/acme/skills.git',
          sourceType: 'git',
          computedHash: 'hash123',
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  describe('addSkillsToLocalLock', () => {
    it('writes every entry with one write and reports the change', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        const changed = await addSkillsToLocalLock(
          {
            'skill-a': { source: 'org/a', sourceType: 'github', computedHash: 'aaa' },
            'skill-b': { source: 'org/b', sourceType: 'github', computedHash: 'bbb' },
          },
          dir
        );

        expect(changed).toBe(true);
        const lock = await readLocalLock(dir);
        expect(Object.keys(lock.skills)).toEqual(['skill-a', 'skill-b']);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('leaves the file untouched when every entry already matches', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        const entries = {
          'skill-a': { source: 'org/a', sourceType: 'github', computedHash: 'aaa' },
          'local-a': { source: './skills/a', sourceType: 'local', computedHash: 'bbb' },
        };
        await addSkillsToLocalLock(entries, dir);
        const before = await readFile(join(dir, 'skills-lock.json'), 'utf-8');

        const changed = await addSkillsToLocalLock(
          {
            'skill-a': {
              source: 'org/a',
              ref: undefined,
              sourceType: 'github',
              computedHash: 'aaa',
            },
            'local-a': {
              source: join(dir, 'skills', 'a'),
              sourceType: 'local',
              computedHash: 'bbb',
            },
          },
          dir
        );

        expect(changed).toBe(false);
        expect(await readFile(join(dir, 'skills-lock.json'), 'utf-8')).toBe(before);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('preserves prototype-named keys', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        const entry = { source: 'org/a', sourceType: 'github' as const, computedHash: 'aaa' };
        await addSkillsToLocalLock({ ['__proto__']: entry }, dir);

        const lock = await readLocalLock(dir);
        expect(Object.hasOwn(lock.skills, '__proto__')).toBe(true);
        expect(lock.skills['__proto__']).toEqual(entry);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  describe('prototype-named skills', () => {
    it('preserves __proto__ when adding and rewriting the lock', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      const entry = { source: 'org/repo', sourceType: 'github', computedHash: 'hash123' };
      try {
        await addSkillToLocalLock('__proto__', entry, dir);
        await addSkillToLocalLock('ordinary-skill', entry, dir);

        const lock = await readLocalLock(dir);
        expect(Object.keys(lock.skills)).toEqual(['__proto__', 'ordinary-skill']);
        expect(Object.hasOwn(lock.skills, '__proto__')).toBe(true);
        expect(lock.skills['__proto__']).toEqual(entry);
        expect(await removeSkillFromLocalLock('__proto__', dir)).toBe(true);
        expect(Object.keys((await readLocalLock(dir)).skills)).toEqual(['ordinary-skill']);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('does not remove inherited names from an empty lock', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        expect(await removeSkillFromLocalLock('constructor', dir)).toBe(false);
        expect(await removeSkillFromLocalLock('__proto__', dir)).toBe(false);
        expect(await readLocalLock(dir)).toEqual({ version: 2, skills: {} });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  describe('removeSkillFromLocalLock', () => {
    it('removes an existing skill', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        await addSkillToLocalLock(
          'my-skill',
          { source: 'org/repo', sourceType: 'github', computedHash: 'hash' },
          dir
        );

        const removed = await removeSkillFromLocalLock('my-skill', dir);
        expect(removed).toBe(true);

        const lock = await readLocalLock(dir);
        expect(lock.skills['my-skill']).toBeUndefined();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('returns false for non-existent skill', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        const removed = await removeSkillFromLocalLock('no-such-skill', dir);
        expect(removed).toBe(false);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  describe('computeSkillFolderHash', () => {
    it('produces a deterministic SHA-256 hash', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        const skillDir = join(dir, 'my-skill');
        await mkdir(skillDir, { recursive: true });
        await writeFile(
          join(skillDir, 'SKILL.md'),
          '---\nname: test\ndescription: test\n---\n# Test\n',
          'utf-8'
        );

        const hash1 = await computeSkillFolderHash(skillDir);
        const hash2 = await computeSkillFolderHash(skillDir);
        expect(hash1).toBe(hash2);
        expect(hash1).toMatch(/^[a-f0-9]{64}$/);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('changes when file content changes', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        const skillDir = join(dir, 'my-skill');
        await mkdir(skillDir, { recursive: true });
        await writeFile(join(skillDir, 'SKILL.md'), 'version 1', 'utf-8');

        const hash1 = await computeSkillFolderHash(skillDir);

        await writeFile(join(skillDir, 'SKILL.md'), 'version 2', 'utf-8');

        const hash2 = await computeSkillFolderHash(skillDir);
        expect(hash1).not.toBe(hash2);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('changes when a file is added', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        const skillDir = join(dir, 'my-skill');
        await mkdir(skillDir, { recursive: true });
        await writeFile(join(skillDir, 'SKILL.md'), 'content', 'utf-8');

        const hash1 = await computeSkillFolderHash(skillDir);

        await writeFile(join(skillDir, 'extra.txt'), 'extra file', 'utf-8');

        const hash2 = await computeSkillFolderHash(skillDir);
        expect(hash1).not.toBe(hash2);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('changes when a file is renamed', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        const skillDir1 = join(dir, 'skill-v1');
        await mkdir(skillDir1, { recursive: true });
        await writeFile(join(skillDir1, 'old-name.md'), 'content', 'utf-8');

        const skillDir2 = join(dir, 'skill-v2');
        await mkdir(skillDir2, { recursive: true });
        await writeFile(join(skillDir2, 'new-name.md'), 'content', 'utf-8');

        const hash1 = await computeSkillFolderHash(skillDir1);
        const hash2 = await computeSkillFolderHash(skillDir2);
        expect(hash1).not.toBe(hash2);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('distinguishes a filename change from an offsetting content change', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        const first = join(dir, 'first');
        const second = join(dir, 'second');
        await mkdir(first);
        await mkdir(second);
        await writeFile(join(first, 'SKILL.md'), 'same skill');
        await writeFile(join(second, 'SKILL.md'), 'same skill');
        await writeFile(join(first, 'a'), 'bc');
        await writeFile(join(second, 'ab'), 'c');

        expect(await computeSkillFolderHash(first)).not.toBe(await computeSkillFolderHash(second));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('includes nested files in subdirectories', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        const skillDir = join(dir, 'my-skill');
        await mkdir(join(skillDir, 'sub'), { recursive: true });
        await writeFile(join(skillDir, 'SKILL.md'), 'root', 'utf-8');
        await writeFile(join(skillDir, 'sub', 'helper.md'), 'nested', 'utf-8');

        const hash1 = await computeSkillFolderHash(skillDir);

        // Changing nested file should change hash
        await writeFile(join(skillDir, 'sub', 'helper.md'), 'changed', 'utf-8');

        const hash2 = await computeSkillFolderHash(skillDir);
        expect(hash1).not.toBe(hash2);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('ignores the files the installer leaves out', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        const skillDir = join(dir, 'my-skill');
        await mkdir(skillDir, { recursive: true });
        await writeFile(join(skillDir, 'SKILL.md'), 'content', 'utf-8');

        const hash1 = await computeSkillFolderHash(skillDir);

        // The installer skips these, so they must not change the hash
        await mkdir(join(skillDir, '.git'), { recursive: true });
        await writeFile(join(skillDir, '.git', 'HEAD'), 'ref: refs/heads/main', 'utf-8');
        await mkdir(join(skillDir, '__pycache__'), { recursive: true });
        await writeFile(join(skillDir, '__pycache__', 'x.pyc'), 'noop', 'utf-8');
        await writeFile(join(skillDir, 'metadata.json'), '{}', 'utf-8');

        const hash2 = await computeSkillFolderHash(skillDir);
        expect(hash1).toBe(hash2);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  describe('merge conflict friendliness', () => {
    it('produces no-conflict output when two skills are added independently', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        // Simulate branch A adding skill-a
        await addSkillToLocalLock(
          'skill-a',
          { source: 'org/a', sourceType: 'github', computedHash: 'aaa' },
          dir
        );
        const branchA = await readFile(join(dir, 'skills-lock.json'), 'utf-8');

        // Reset to empty
        await writeFile(join(dir, 'skills-lock.json'), '{"version":2,"skills":{}}', 'utf-8');

        // Simulate branch B adding skill-b
        await addSkillToLocalLock(
          'skill-b',
          { source: 'org/b', sourceType: 'github', computedHash: 'bbb' },
          dir
        );
        const branchB = await readFile(join(dir, 'skills-lock.json'), 'utf-8');

        // Both branches produce valid JSON with no timestamps to conflict on
        const parsedA = JSON.parse(branchA);
        const parsedB = JSON.parse(branchB);
        expect(parsedA.skills['skill-a']).toBeDefined();
        expect(parsedA.skills['skill-a'].computedHash).toBeDefined();
        expect(parsedB.skills['skill-b']).toBeDefined();
        expect(parsedB.skills['skill-b'].computedHash).toBeDefined();

        // No timestamps present
        expect(parsedA.skills['skill-a'].installedAt).toBeUndefined();
        expect(parsedA.skills['skill-a'].updatedAt).toBeUndefined();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });
});

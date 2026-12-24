import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { installSkills } from '../src/index.ts';
import { withFileLock } from '../src/lock/file.ts';
import {
  addSkillToLocalLock,
  addSkillsToLocalLock,
  computeSkillFolderHash,
  readLocalLock,
  removeSkillFromLocalLock,
} from '../src/lock/local.ts';

describe('local-lock', () => {
  describe('readLocalLock', () => {
    it.each([
      ['an array of skills', { version: 2, skills: [] }],
      ['a null entry', { version: 2, skills: { alpha: null } }],
      ['an array entry', { version: 1, skills: { alpha: [] } }],
      ['a string entry', { version: 2, skills: { alpha: 'text' } }],
      ['a boolean entry', { version: 2, skills: { alpha: false } }],
    ])('rejects a lock with %s', async (_, lock) => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-invalid-test-'));
      try {
        await writeFile(join(dir, 'skills-lock.json'), JSON.stringify(lock));
        await expect(readLocalLock(dir)).rejects.toMatchObject({
          code: 'SKILLS_INVALID_LOCAL_LOCK',
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  describe('addSkillToLocalLock', () => {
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

    it('preserves mutual exclusion across concurrent stale-lock recovery and keeps replacement locks on release', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-stale-race-test-'));
      try {
        const targetPath = join(dir, 'skills-lock.json');
        const mutexPath = `${targetPath}.lock`;
        const busy = () => new Error('busy');

        // Seed a stale lock and race 6 waiters to recover it; at most 1 may run at once.
        await writeFile(mutexPath, 'crashed:0');
        const old = new Date(Date.now() - 60_000);
        await utimes(mutexPath, old, old);

        let active = 0;
        let maxActive = 0;
        await Promise.all(
          Array.from({ length: 6 }, () =>
            withFileLock(targetPath, busy, async () => {
              active += 1;
              maxActive = Math.max(maxActive, active);
              await new Promise((r) => setTimeout(r, 15));
              active -= 1;
            })
          )
        );
        expect(maxActive).toBe(1);
        expect(await readdir(dir)).toEqual([]);

        // If a holder's lock file is replaced by another token before release, finally must not delete it.
        await withFileLock(targetPath, busy, async () => {
          await writeFile(mutexPath, 'other-holder:token', 'utf-8');
        });
        expect(await readFile(mutexPath, 'utf-8')).toBe('other-holder:token');
        await rm(mutexPath);

        // Stale non-file lock/recover paths (e.g. a directory committed in a repo) must not hang.
        const recoverDir = `${mutexPath}.recover`;
        await mkdir(recoverDir);
        await utimes(recoverDir, old, old);
        const started = Date.now();
        await withFileLock(targetPath, busy, async () => {});
        expect(Date.now() - started).toBeLessThan(1_000);
        expect(await readdir(dir)).toEqual(['skills-lock.json.lock.recover']);
        await rm(recoverDir, { recursive: true });

        await mkdir(mutexPath);
        await utimes(mutexPath, old, old);
        await expect(withFileLock(targetPath, busy, async () => {})).rejects.toThrow('busy');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('preserves concurrent writes when readLocalLock persists a v1 migration', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-migrate-race-test-'));
      try {
        await writeFile(
          join(dir, 'skills-lock.json'),
          JSON.stringify({
            version: 1,
            skills: {
              alpha: { source: 'org/alpha', sourceType: 'github', computedHash: 'old-hash' },
            },
          })
        );

        await Promise.all([
          readLocalLock(dir, { persistMigration: true }),
          addSkillToLocalLock(
            'beta',
            { source: 'org/beta', sourceType: 'github', computedHash: 'hash-beta' },
            dir
          ),
        ]);

        const lock = JSON.parse(await readFile(join(dir, 'skills-lock.json'), 'utf-8'));
        expect(lock.version).toBe(2);
        expect(Object.keys(lock.skills).sort()).toEqual(['alpha', 'beta']);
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
  });

  describe('removeSkillFromLocalLock', () => {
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

  describe('addSkillsToLocalLock', () => {
    it('batches entries, preserves __proto__, and skips writing when unchanged', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lock-test-'));
      try {
        const wrote = await addSkillsToLocalLock(
          [
            {
              name: 'skill-a',
              entry: { source: 'org/a', sourceType: 'github', computedHash: 'aaa' },
            },
            {
              name: 'local-a',
              entry: { source: './skills/a', sourceType: 'local', computedHash: 'bbb' },
            },
            {
              name: '__proto__',
              entry: { source: 'org/p', sourceType: 'github', computedHash: 'ppp' },
            },
          ],
          dir
        );
        expect(wrote).toBe(true);
        const lock = await readLocalLock(dir);
        expect(Object.hasOwn(lock.skills, '__proto__')).toBe(true);
        expect(lock.skills['__proto__']?.source).toBe('org/p');

        const before = await readFile(join(dir, 'skills-lock.json'), 'utf-8');
        const wroteAgain = await addSkillsToLocalLock(
          [
            {
              name: 'skill-a',
              entry: { source: 'org/a', ref: undefined, sourceType: 'github', computedHash: 'aaa' },
            },
            {
              name: 'local-a',
              entry: { source: join(dir, 'skills', 'a'), sourceType: 'local', computedHash: 'bbb' },
            },
          ],
          dir
        );
        expect(wroteAgain).toBe(false);
        expect(await readFile(join(dir, 'skills-lock.json'), 'utf-8')).toBe(before);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  describe('computeSkillFolderHash', () => {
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
});

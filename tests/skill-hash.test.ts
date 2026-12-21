import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  computeLegacySkillFolderHash,
  getLockedSkillState,
  readLocalLock,
} from '../src/lock/local.ts';
import { computeSkillFolderHash, hashSkillFiles } from '../src/skills/hash.ts';

describe('hashSkillFiles', () => {
  it('sorts paths by UTF-8 bytes, not locale', () => {
    const files = [
      { path: 'b.md', content: '1' },
      { path: 'B.md', content: '2' },
      { path: 'ä.md', content: '3' },
    ];
    expect(hashSkillFiles(files)).toBe(hashSkillFiles([files[1]!, files[0]!, files[2]!]));
    expect(hashSkillFiles(files)).toBe(hashSkillFiles([files[2]!, files[1]!, files[0]!]));
  });
});

describe('computeSkillFolderHash', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'skill-hash-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function writeSkill(skillDir: string): Promise<void> {
    await mkdir(join(skillDir, 'docs'), { recursive: true });
    await writeFile(join(skillDir, 'SKILL.md'), 'a\n');
    await writeFile(join(skillDir, 'docs', 'b.md'), 'b\n');
  }

  it('hashes symlinked files by their content', async () => {
    const linked = join(dir, 'linked');
    await writeSkill(linked);
    await rm(join(linked, 'docs', 'b.md'));
    await writeFile(join(linked, 'b-source.md'), 'b\n');
    await symlink('../b-source.md', join(linked, 'docs', 'b.md'));

    const plain = join(dir, 'plain');
    await writeSkill(plain);
    await writeFile(join(plain, 'b-source.md'), 'b\n');

    expect(await computeSkillFolderHash(linked)).toBe(await computeSkillFolderHash(plain));
  });
});

describe('lock v2', () => {
  let dir: string;
  const skillDir = (name: string) => join(dir, '.agents', 'skills', name);

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'lock-v2-'));
    await mkdir(skillDir('alpha'), { recursive: true });
    await writeFile(join(skillDir('alpha'), 'SKILL.md'), 'a\n');
    await mkdir(skillDir('gamma'), { recursive: true });
    await writeFile(join(skillDir('gamma'), 'SKILL.md'), 'g\n');
    const entry = { source: 'owner/repo', sourceType: 'github' };
    await writeFile(
      join(dir, 'skills-lock.json'),
      JSON.stringify({
        version: 1,
        skills: {
          alpha: { ...entry, computedHash: await computeLegacySkillFolderHash(skillDir('alpha')) },
          beta: { ...entry, computedHash: 'v1-hash' },
          // Installed, but edited since the v1 lock was written
          gamma: { ...entry, computedHash: 'v1-hash' },
        },
      })
    );
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('writes the migrated lock when asked', async () => {
    await readLocalLock(dir, { persistMigration: true });

    const written = JSON.parse(await readFile(join(dir, 'skills-lock.json'), 'utf-8'));
    expect(written.version).toBe(2);
    expect(written.skills.alpha.source).toBe('owner/repo');
    expect(written.skills.alpha.computedHash).toBe(await computeSkillFolderHash(skillDir('alpha')));
  });

  it('reports installed skills as tracked, modified or missing', async () => {
    const lock = await readLocalLock(dir);
    expect(await getLockedSkillState('alpha', lock.skills.alpha!, dir)).toBe('tracked');
    expect(await getLockedSkillState('beta', lock.skills.beta!, dir)).toBe('missing');
    expect(await getLockedSkillState('gamma', lock.skills.gamma!, dir)).toBe('modified');

    await writeFile(join(skillDir('alpha'), 'SKILL.md'), 'a\r\n');
    expect(await getLockedSkillState('alpha', lock.skills.alpha!, dir)).toBe('tracked');

    await writeFile(join(skillDir('alpha'), 'SKILL.md'), 'edited\n');
    expect(await getLockedSkillState('alpha', lock.skills.alpha!, dir)).toBe('modified');
  });
});

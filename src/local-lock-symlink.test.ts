import { mkdtemp, lstat, readFile, symlink, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

import { writeFileAtomic } from './local-lock.ts';

describe('writeFileAtomic with a symlinked lock', () => {
  it.skipIf(process.platform === 'win32')(
    'writes through the link instead of replacing it',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'skills-lock-symlink-'));
      try {
        const target = join(dir, 'shared-lock.json');
        const linkPath = join(dir, 'skills-lock.json');
        await writeFile(target, '{"version":2,"skills":{}}');
        await symlink(target, linkPath);

        await writeFileAtomic(linkPath, '{"version":2,"skills":{"demo":{}}}');

        expect((await lstat(linkPath)).isSymbolicLink()).toBe(true);
        expect(await readFile(target, 'utf-8')).toBe('{"version":2,"skills":{"demo":{}}}');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  );
});

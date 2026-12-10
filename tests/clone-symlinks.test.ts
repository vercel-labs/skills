import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { realpath } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findCloneRoot, markClone, unmarkClone } from '../src/sources/clone-marker.ts';

describe('findCloneRoot', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'skills-clone-root-'));
    mkdirSync(join(root, '.git'));
  });

  afterEach(async () => {
    await unmarkClone(root);
    rmSync(root, { recursive: true, force: true });
  });

  it('returns null after unmarking a clone root', async () => {
    await markClone(root);
    mkdirSync(join(root, 'skills', 'a'), { recursive: true });
    await unmarkClone(root);

    expect(await findCloneRoot(join(root, 'skills', 'a'))).toBeNull();
  });

  it('walks past the .git file of a submodule', async () => {
    await markClone(root);
    mkdirSync(join(root, 'vendor', 'lib'), { recursive: true });
    writeFileSync(join(root, 'vendor', 'lib', '.git'), 'gitdir: ../../.git/modules/lib\n');

    expect(await findCloneRoot(join(root, 'vendor', 'lib'))).toBe(await realpath(root));
  });
});

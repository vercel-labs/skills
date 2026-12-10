import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/utils/test-utils.ts';

const CONFLICTED_LOCK = `<<<<<<< HEAD
{ "version": 2, "skills": {} }
=======
{ "version": 2, "skills": {} }
>>>>>>> feature-branch
`;

function skillMd(name: string): string {
  return `---
name: ${name}
description: ${name} description
---
# ${name}
`;
}

describe('commands with an invalid skills-lock.json', { timeout: 30000 }, () => {
  let testDir: string;
  let sourceDir: string;
  let projectDir: string;
  let lockPath: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `skills-invalid-lock-${Date.now()}-${process.pid}`);
    sourceDir = join(testDir, 'source');
    projectDir = join(testDir, 'project');
    lockPath = join(projectDir, 'skills-lock.json');
    for (const name of ['alpha', 'beta']) {
      mkdirSync(join(sourceDir, 'skills', name), { recursive: true });
      writeFileSync(join(sourceDir, 'skills', name, 'SKILL.md'), skillMd(name));
    }
    mkdirSync(join(projectDir, '.agents', 'skills', 'alpha'), { recursive: true });
    writeFileSync(join(projectDir, '.agents', 'skills', 'alpha', 'SKILL.md'), skillMd('alpha'));
    writeFileSync(lockPath, CONFLICTED_LOCK);
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  function expectLockUntouched(): void {
    expect(readFileSync(lockPath, 'utf-8')).toBe(CONFLICTED_LOCK);
  }

  it('list warns and still lists installed skills', () => {
    const result = runCli(['list'], projectDir);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain(`Warning: [SKILLS_INVALID_LOCAL_LOCK] Invalid ${lockPath}`);
    expect(result.stdout).toContain('alpha');
    expectLockUntouched();
  });

  it('add treats an invalid lock inside the source repo as empty', () => {
    writeFileSync(join(sourceDir, 'skills-lock.json'), CONFLICTED_LOCK);
    rmSync(lockPath);

    const result = runCli(['add', sourceDir, '--skill', 'beta', '-y'], projectDir);

    expect(result.exitCode).toBe(0);
    expect(existsSync(join(projectDir, '.agents', 'skills', 'beta', 'SKILL.md'))).toBe(true);
  });
});

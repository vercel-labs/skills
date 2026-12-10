import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/utils/test-utils.ts';

// Regression tests for #604: `remove --all -g` must only remove skills tracked in the
// global lock file, never user-managed skills that share the global skills directory.
describe('remove --all --global lockfile ownership', { timeout: 30000 }, () => {
  let testDir: string;
  let testHome: string;
  let globalSkillsDir: string;

  function createSkill(name: string): string {
    const skillDir = join(globalSkillsDir, name);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${name} skill\n---\n\n# ${name}\n`
    );
    return skillDir;
  }

  beforeEach(() => {
    testDir = join(tmpdir(), `skills-remove-global-lock-${Date.now()}`);
    testHome = join(testDir, 'home');
    globalSkillsDir = join(testHome, '.agents', 'skills');
    mkdirSync(join(testDir, 'project'), { recursive: true });
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('removes nothing when no global skills are tracked', () => {
    const manualDir = createSkill('manual-skill');

    const result = runCli(['remove', '--all', '--global', '-y'], join(testDir, 'project'), {
      HOME: testHome,
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('No globally managed skills found to remove');
    expect(result.stdout + result.stderr).toContain('Skipped 1 untracked skill(s)');
    expect(existsSync(manualDir)).toBe(true);
  });
});

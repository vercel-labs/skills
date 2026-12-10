/**
 * Regression tests for symlink installs when canonical and agent paths match.
 */

import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { installSkillForAgent } from '../src/agents/installer.ts';

async function makeSkillSource(root: string, name: string): Promise<string> {
  const dir = join(root, 'source-skill');
  await mkdir(dir, { recursive: true });
  const skillMd = `---\nname: ${name}\ndescription: test\n---\n`;
  await writeFile(join(dir, 'SKILL.md'), skillMd, 'utf-8');
  return dir;
}

describe('installer symlink regression', () => {
  it('skips agent installs that would overwrite the source directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'add-skill-'));
    const projectDir = join(root, 'project');
    await mkdir(projectDir, { recursive: true });

    const skillName = 'source-overlap-skill';
    const skillDir = join(projectDir, 'skills', skillName);
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, 'SKILL.md'),
      `---\nname: ${skillName}\ndescription: test\n---\n`,
      'utf-8'
    );
    await writeFile(join(skillDir, 'extra.txt'), 'preserve me\n', 'utf-8');

    try {
      const result = await installSkillForAgent(
        { name: skillName, description: 'test', path: skillDir },
        'openclaw',
        { cwd: projectDir, mode: 'symlink', global: false }
      );

      expect(result.success).toBe(true);
      expect(result.skipped).toBe(true);

      const stats = await lstat(skillDir);
      expect(stats.isDirectory()).toBe(true);
      expect(stats.isSymbolicLink()).toBe(false);
      await expect(readFile(join(skillDir, 'SKILL.md'), 'utf-8')).resolves.toContain(
        `name: ${skillName}`
      );
      await expect(readFile(join(skillDir, 'extra.txt'), 'utf-8')).resolves.toBe('preserve me\n');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // Regression test for #456 and #481: when the agent skills dir itself is a symlink
  it.each([
    ['deeper', ['dotfiles', 'config', 'claude', 'skills']],
    ['shallower', ['skills']],
  ])(
    'links to the canonical dir when the agent skills dir is a symlink to a %s directory',
    async (_depth, realSkillsSegments) => {
      // Resolve the temp root so macOS's /var -> /private/var cannot mask a wrong relative link
      const root = await realpath(await mkdtemp(join(tmpdir(), 'add-skill-')));
      const projectDir = join(root, 'project');
      await mkdir(join(projectDir, '.claude'), { recursive: true });

      const realSkillsDir = join(root, ...realSkillsSegments);
      await mkdir(realSkillsDir, { recursive: true });
      await symlink(realSkillsDir, join(projectDir, '.claude', 'skills'));

      const skillName = 'symlinked-agent-dir-skill';
      const skillDir = await makeSkillSource(root, skillName);

      try {
        const result = await installSkillForAgent(
          { name: skillName, description: 'test', path: skillDir },
          'claude-code',
          { cwd: projectDir, mode: 'symlink', global: false }
        );

        expect(result.success).toBe(true);
        expect(result.symlinkFailed).toBeUndefined();

        const claudeSkillDir = join(projectDir, '.claude', 'skills', skillName);
        const canonicalSkillDir = join(projectDir, '.agents', 'skills', skillName);
        expect((await lstat(claudeSkillDir)).isSymbolicLink()).toBe(true);
        expect(await realpath(claudeSkillDir)).toBe(await realpath(canonicalSkillDir));
        // Relative, so a committed project install still resolves in another clone
        if (process.platform !== 'win32') {
          expect(isAbsolute(await readlink(claudeSkillDir))).toBe(false);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  );

  it('replaces a dangling link left by an earlier install into a symlinked skills dir', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'add-skill-')));
    const projectDir = join(root, 'project');
    await mkdir(join(projectDir, '.claude'), { recursive: true });

    const realSkillsDir = join(root, 'dotfiles', 'config', 'claude', 'skills');
    await mkdir(realSkillsDir, { recursive: true });
    const claudeSkillsDir = join(projectDir, '.claude', 'skills');
    await symlink(realSkillsDir, claudeSkillsDir);

    const skillName = 'dangling-link-skill';
    const skillDir = await makeSkillSource(root, skillName);
    const claudeSkillDir = join(claudeSkillsDir, skillName);
    const canonicalSkillDir = join(projectDir, '.agents', 'skills', skillName);

    // The link earlier versions wrote: right from the symlink's path, dangling from the real one
    await symlink(relative(claudeSkillsDir, canonicalSkillDir), claudeSkillDir);

    try {
      const result = await installSkillForAgent(
        { name: skillName, description: 'test', path: skillDir },
        'claude-code',
        { cwd: projectDir, mode: 'symlink', global: false }
      );

      expect(result.success).toBe(true);
      expect(result.symlinkFailed).toBeUndefined();
      expect(await realpath(claudeSkillDir)).toBe(await realpath(canonicalSkillDir));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

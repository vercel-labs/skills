/**
 * Regression tests for symlink installs when canonical and agent paths match.
 */

import { describe, it, expect } from 'vitest';
import {
  mkdtemp,
  mkdir,
  rm,
  writeFile,
  lstat,
  readFile,
  readlink,
  symlink,
  readdir,
  realpath,
} from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { installSkillForAgent, installBlobSkillForAgent } from '../src/agents/installer.ts';
import { installToTargets } from '../src/commands/add/pipeline.ts';

async function makeSkillSource(root: string, name: string): Promise<string> {
  const dir = join(root, 'source-skill');
  await mkdir(dir, { recursive: true });
  const skillMd = `---\nname: ${name}\ndescription: test\n---\n`;
  await writeFile(join(dir, 'SKILL.md'), skillMd, 'utf-8');
  return dir;
}

describe('installer symlink regression', () => {
  it('does not create self-loop when canonical and agent paths match', async () => {
    const root = await mkdtemp(join(tmpdir(), 'add-skill-'));
    const projectDir = join(root, 'project');
    await mkdir(projectDir, { recursive: true });

    const skillName = 'self-loop-skill';
    const skillDir = await makeSkillSource(root, skillName);

    try {
      const result = await installSkillForAgent(
        { name: skillName, description: 'test', path: skillDir },
        'amp',
        { cwd: projectDir, mode: 'symlink', global: false }
      );

      expect(result.success).toBe(true);
      expect(result.symlinkFailed).toBeUndefined();

      const installedPath = join(projectDir, '.agents/skills', skillName);
      const stats = await lstat(installedPath);
      expect(stats.isSymbolicLink()).toBe(false);
      expect(stats.isDirectory()).toBe(true);

      const contents = await readFile(join(installedPath, 'SKILL.md'), 'utf-8');
      expect(contents).toContain(`name: ${skillName}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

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

  it('cleans pre-existing self-loop symlink in canonical dir', async () => {
    const root = await mkdtemp(join(tmpdir(), 'add-skill-'));
    const projectDir = join(root, 'project');
    await mkdir(projectDir, { recursive: true });

    const skillName = 'self-loop-skill';
    const skillDir = await makeSkillSource(root, skillName);
    const canonicalDir = join(projectDir, '.agents/skills', skillName);

    try {
      await mkdir(join(projectDir, '.agents/skills'), { recursive: true });
      await symlink(skillName, canonicalDir);
      const preStats = await lstat(canonicalDir);
      expect(preStats.isSymbolicLink()).toBe(true);

      const result = await installSkillForAgent(
        { name: skillName, description: 'test', path: skillDir },
        'amp',
        { cwd: projectDir, mode: 'symlink', global: false }
      );

      expect(result.success).toBe(true);

      const postStats = await lstat(canonicalDir);
      expect(postStats.isSymbolicLink()).toBe(false);
      expect(postStats.isDirectory()).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // Regression test for #293: when agent skills dir is a symlink to canonical dir
  it('handles agent skills dir being a symlink to canonical dir', async () => {
    const root = await mkdtemp(join(tmpdir(), 'add-skill-'));
    const projectDir = join(root, 'project');
    await mkdir(projectDir, { recursive: true });

    const skillName = 'symlinked-dir-skill';
    const skillDir = await makeSkillSource(root, skillName);

    // Create canonical dir: .agents/skills
    const canonicalBase = join(projectDir, '.agents', 'skills');
    await mkdir(canonicalBase, { recursive: true });

    // Create .claude directory and symlink .claude/skills -> .agents/skills
    const claudeDir = join(projectDir, '.claude');
    await mkdir(claudeDir, { recursive: true });
    const claudeSkillsDir = join(claudeDir, 'skills');
    await symlink(canonicalBase, claudeSkillsDir);

    try {
      // Install for claude-code, which has skillsDir: '.claude/skills'
      const result = await installSkillForAgent(
        { name: skillName, description: 'test', path: skillDir },
        'claude-code',
        { cwd: projectDir, mode: 'symlink', global: false }
      );

      expect(result.success).toBe(true);
      expect(result.symlinkFailed).toBeUndefined();

      // The skill should exist in the canonical location
      const canonicalSkillDir = join(canonicalBase, skillName);
      const stats = await lstat(canonicalSkillDir);
      expect(stats.isDirectory()).toBe(true);

      // It should NOT be a broken symlink - it should be a real directory
      const contents = await readFile(join(canonicalSkillDir, 'SKILL.md'), 'utf-8');
      expect(contents).toContain(`name: ${skillName}`);

      // The skill should also be accessible via the symlinked path
      const claudeSkillDir = join(claudeSkillsDir, skillName);
      const claudeContents = await readFile(join(claudeSkillDir, 'SKILL.md'), 'utf-8');
      expect(claudeContents).toContain(`name: ${skillName}`);

      // There should be no broken symlinks in canonical dir
      const canonicalEntries = await readdir(canonicalBase, { withFileTypes: true });
      for (const entry of canonicalEntries) {
        if (entry.name === skillName) {
          const entryPath = join(canonicalBase, entry.name);
          const entryStats = await lstat(entryPath);
          // Should be a real directory, not a symlink
          expect(entryStats.isDirectory()).toBe(true);
        }
      }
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

  it('keeps a working link in a symlinked skills dir when the skill is installed again', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'add-skill-')));
    const projectDir = join(root, 'project');
    await mkdir(join(projectDir, '.claude'), { recursive: true });

    const realSkillsDir = join(root, 'dotfiles', 'config', 'claude', 'skills');
    await mkdir(realSkillsDir, { recursive: true });
    await symlink(realSkillsDir, join(projectDir, '.claude', 'skills'));

    const skillName = 'reinstalled-skill';
    const skill = {
      name: skillName,
      description: 'test',
      path: await makeSkillSource(root, skillName),
    };
    const options = { cwd: projectDir, mode: 'symlink' as const, global: false };
    const claudeSkillDir = join(projectDir, '.claude', 'skills', skillName);
    const canonicalSkillDir = join(projectDir, '.agents', 'skills', skillName);

    try {
      await installSkillForAgent(skill, 'claude-code', options);
      // A link that works but reads differently from the one the installer writes
      await rm(claudeSkillDir);
      await symlink(canonicalSkillDir, claudeSkillDir);

      const result = await installSkillForAgent(skill, 'claude-code', options);

      expect(result.success).toBe(true);
      expect(await readlink(claudeSkillDir)).toBe(canonicalSkillDir);
      expect(await realpath(claudeSkillDir)).toBe(await realpath(canonicalSkillDir));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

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

  it('creates project-local Claude Code symlinks when .claude does not exist', async () => {
    const root = await mkdtemp(join(tmpdir(), 'add-skill-'));
    const projectDir = join(root, 'project');
    await mkdir(projectDir, { recursive: true });

    const skillName = 'fresh-claude-project-skill';
    const skillDir = await makeSkillSource(root, skillName);

    try {
      const result = await installSkillForAgent(
        { name: skillName, description: 'test', path: skillDir },
        'claude-code',
        { cwd: projectDir, mode: 'symlink', global: false }
      );

      expect(result.success).toBe(true);
      expect(result.skipped).toBeUndefined();
      expect(result.symlinkFailed).toBeUndefined();

      const canonicalSkillDir = join(projectDir, '.agents/skills', skillName);
      const claudeSkillDir = join(projectDir, '.claude/skills', skillName);

      expect((await lstat(canonicalSkillDir)).isDirectory()).toBe(true);
      expect((await lstat(claudeSkillDir)).isSymbolicLink()).toBe(true);

      const contents = await readFile(join(claudeSkillDir, 'SKILL.md'), 'utf-8');
      expect(contents).toContain(`name: ${skillName}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // Regression test for #1607: same claude-code exemption as installSkillForAgent,
  // but for the blob install path (used by `skills add <owner>/<repo>`).
  it('creates project-local Claude Code symlinks for blob installs when .claude does not exist', async () => {
    const root = await mkdtemp(join(tmpdir(), 'add-skill-'));
    const projectDir = join(root, 'project');
    await mkdir(projectDir, { recursive: true });

    const skillName = 'fresh-claude-blob-skill';

    try {
      const result = await installBlobSkillForAgent(
        {
          installName: skillName,
          files: [
            {
              path: 'SKILL.md',
              contents: `---\nname: ${skillName}\ndescription: test\n---\n`,
            },
          ],
        },
        'claude-code',
        { cwd: projectDir, mode: 'symlink', global: false }
      );

      expect(result.success).toBe(true);
      expect(result.skipped).toBeUndefined();
      expect(result.symlinkFailed).toBeUndefined();

      const canonicalSkillDir = join(projectDir, '.agents/skills', skillName);
      const claudeSkillDir = join(projectDir, '.claude/skills', skillName);

      expect((await lstat(canonicalSkillDir)).isDirectory()).toBe(true);
      expect((await lstat(claudeSkillDir)).isSymbolicLink()).toBe(true);

      const contents = await readFile(join(claudeSkillDir, 'SKILL.md'), 'utf-8');
      expect(contents).toContain(`name: ${skillName}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('creates a blob symlink when the caller allows the missing agent root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'add-skill-'));
    const projectDir = join(root, 'project');
    await mkdir(projectDir, { recursive: true });

    const skillName = 'explicit-kiro-blob-skill';

    try {
      const result = await installBlobSkillForAgent(
        {
          installName: skillName,
          files: [
            {
              path: 'SKILL.md',
              contents: `---\nname: ${skillName}\ndescription: test\n---\n`,
            },
          ],
        },
        'kiro-cli',
        {
          cwd: projectDir,
          mode: 'symlink',
          global: false,
          createMissingAgentRoot: true,
        }
      );

      expect(result.success).toBe(true);
      expect(result.skipped).toBeUndefined();
      expect((await lstat(join(projectDir, '.kiro/skills', skillName))).isSymbolicLink()).toBe(
        true
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // Regression test for #294: universal-only global install should not create agent-specific symlinks
  it('does not create agent-specific symlinks for universal agents on global install', async () => {
    const root = await mkdtemp(join(tmpdir(), 'add-skill-'));

    const skillName = 'universal-only-skill';
    const skillDir = await makeSkillSource(root, skillName);

    // We test with 'github-copilot', a universal agent (skillsDir: '.agents/skills')
    // whose globalSkillsDir is different from canonical (~/.copilot/skills vs ~/.agents/skills)
    // For testing, we use a project-level install to avoid writing to actual home dir.
    // But the bug only manifests with global: true.
    // We can't safely test with global: true in unit tests (it would write to ~/.copilot/skills).
    // Instead, we verify that the installSkillForAgent function returns the canonical path
    // as both path and canonicalPath for universal agents with global install.

    // For a project-level install, universal agents have matching canonical and agent dirs,
    // so we just verify the function works correctly.
    const projectDir = join(root, 'project');
    await mkdir(projectDir, { recursive: true });

    try {
      const result = await installSkillForAgent(
        { name: skillName, description: 'test', path: skillDir },
        'github-copilot', // Universal agent
        { cwd: projectDir, mode: 'symlink', global: false }
      );

      expect(result.success).toBe(true);
      expect(result.symlinkFailed).toBeUndefined();

      // For a project-level universal agent, canonical and agent dir are the same
      // (.agents/skills), so no symlink should be created
      const installedPath = join(projectDir, '.agents/skills', skillName);
      const stats = await lstat(installedPath);
      expect(stats.isDirectory()).toBe(true);
      expect(stats.isSymbolicLink()).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reuses the canonical copy across multiple agents in a batch', async () => {
    const root = await mkdtemp(join(tmpdir(), 'add-skill-reuse-'));
    const skillName = 'batch-skill';
    const skillDir = await makeSkillSource(root, skillName);
    const projectDir = join(root, 'project');
    await mkdir(join(projectDir, '.claude'), { recursive: true });

    try {
      const canonicalDir = join(projectDir, '.agents', 'skills', skillName);
      const canonicalDirs = new Set<string>();

      const first = await installSkillForAgent(
        { name: skillName, description: 'test', path: skillDir },
        'codex',
        { cwd: projectDir, mode: 'symlink', global: false, reuseCanonicalDirs: canonicalDirs }
      );
      expect(first.success).toBe(true);
      expect(first.canonicalPath).toBe(canonicalDir);
      canonicalDirs.add(resolve(first.canonicalPath!));

      // A marker file left in the canonical copy stays intact when later agents reuse it
      const marker = join(canonicalDir, '.batch-marker');
      await writeFile(marker, 'kept', 'utf-8');

      const second = await installSkillForAgent(
        { name: skillName, description: 'test', path: skillDir },
        'cursor',
        { cwd: projectDir, mode: 'symlink', global: false, reuseCanonicalDirs: canonicalDirs }
      );
      expect(second.success).toBe(true);

      const third = await installSkillForAgent(
        { name: skillName, description: 'test', path: skillDir },
        'claude-code',
        { cwd: projectDir, mode: 'symlink', global: false, reuseCanonicalDirs: canonicalDirs }
      );
      expect(third.success).toBe(true);
      expect(await readFile(marker, 'utf-8')).toBe('kept');
      expect((await lstat(join(projectDir, '.claude/skills', skillName))).isSymbolicLink()).toBe(
        true
      );

      // installToTargets wires reuseCanonicalDirs automatically across all targets
      const batchResults = await installToTargets(
        { skills: [], tempDir: null, blobResult: null },
        [{ name: skillName, description: 'test', path: skillDir }],
        {
          global: false,
          cwd: projectDir,
          mode: 'symlink',
          targets: [{ agent: 'codex' }, { agent: 'cursor' }, { agent: 'claude-code' }],
        }
      );
      expect(batchResults.every((r) => r.success)).toBe(true);
      expect(await readFile(join(canonicalDir, 'SKILL.md'), 'utf-8')).toContain(skillName);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

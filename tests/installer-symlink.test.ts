/**
 * Regression tests for symlink installs when canonical and agent paths match.
 */

import { existsSync } from 'node:fs';
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  installBlobSkillForAgent,
  installSkillForAgent,
  installWellKnownSkillForAgent,
} from '../src/agents/installer.ts';
import { applyResultsGitignore } from '../src/commands/add/output.ts';
import { collectInstalled, installToTargets } from '../src/commands/add/pipeline.ts';
import type { WellKnownSkill } from '../src/sources/wellknown.ts';
import { createTestHomeEnvironment } from '../src/utils/test-utils.ts';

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
    const skillDir = join(projectDir, '.claude', 'skills', skillName);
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
        'claude-code',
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

  it('fails when the source directory contains the install directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'add-skill-'));
    const name = 'root-skill';
    await writeFile(join(root, 'SKILL.md'), `---\nname: ${name}\ndescription: test\n---\n`);

    try {
      for (const mode of ['symlink', 'copy'] as const) {
        for (const agent of ['claude-code', 'codex'] as const) {
          const result = await installSkillForAgent(
            { name, description: 'test', path: root },
            agent,
            {
              cwd: root,
              mode,
              createMissingAgentRoot: true,
            }
          );

          expect(result.success).toBe(false);
          expect(result.error).toContain('contains the install directory');
        }
      }
      expect(await readdir(root)).toEqual(['SKILL.md']);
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
  it('does not install AstrBot skills into bare data/ without AstrBot markers', async () => {
    const root = await mkdtemp(join(tmpdir(), 'add-skill-'));
    const projectDir = join(root, 'project');
    await mkdir(join(projectDir, 'data'), { recursive: true });

    const skillName = 'astrbot-generic-data-skill';
    const skillDir = await makeSkillSource(root, skillName);

    try {
      const result = await installSkillForAgent(
        { name: skillName, description: 'test', path: skillDir },
        'astrbot',
        { cwd: projectDir, mode: 'symlink', global: false }
      );

      expect(result.success).toBe(true);
      expect(result.skipped).toBe(true);
      await expect(lstat(join(projectDir, 'data', 'skills', skillName))).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('still skips AstrBot project install when only global AstrBot is present', async () => {
    const root = await mkdtemp(join(tmpdir(), 'add-skill-'));
    const projectDir = join(root, 'project');
    await mkdir(join(projectDir, 'data'), { recursive: true });

    const skillName = 'astrbot-global-only-skill';
    const skillDir = await makeSkillSource(root, skillName);
    vi.stubEnv('ASTRBOT_ROOT', '/opt/astrbot');

    try {
      const result = await installSkillForAgent(
        { name: skillName, description: 'test', path: skillDir },
        'astrbot',
        { cwd: projectDir, mode: 'symlink', global: false }
      );

      expect(result.success).toBe(true);
      expect(result.skipped).toBe(true);
      await expect(lstat(join(projectDir, 'data', 'skills', skillName))).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('installs AstrBot skills when cwd/astrbot marks an AstrBot project', async () => {
    const root = await mkdtemp(join(tmpdir(), 'add-skill-'));
    const projectDir = join(root, 'project');
    await mkdir(join(projectDir, 'astrbot'), { recursive: true });

    const skillName = 'astrbot-source-project-skill';
    const skillDir = await makeSkillSource(root, skillName);

    try {
      const result = await installSkillForAgent(
        { name: skillName, description: 'test', path: skillDir },
        'astrbot',
        { cwd: projectDir, mode: 'symlink', global: false }
      );

      expect(result.success).toBe(true);
      expect(result.skipped).toBeUndefined();

      const astrbotSkillDir = join(projectDir, 'data', 'skills', skillName);
      expect((await lstat(astrbotSkillDir)).isSymbolicLink()).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('installs AstrBot skills when data/plugins marks an AstrBot project', async () => {
    const root = await mkdtemp(join(tmpdir(), 'add-skill-'));
    const projectDir = join(root, 'project');
    await mkdir(join(projectDir, 'data', 'plugins'), { recursive: true });

    const skillName = 'astrbot-marked-project-skill';
    const skillDir = await makeSkillSource(root, skillName);

    try {
      const result = await installSkillForAgent(
        { name: skillName, description: 'test', path: skillDir },
        'astrbot',
        { cwd: projectDir, mode: 'symlink', global: false }
      );

      expect(result.success).toBe(true);
      expect(result.skipped).toBeUndefined();

      const astrbotSkillDir = join(projectDir, 'data', 'skills', skillName);
      expect((await lstat(astrbotSkillDir)).isSymbolicLink()).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('skips AstrBot blob install into bare data/ even when ASTRBOT_ROOT is set', async () => {
    const root = await mkdtemp(join(tmpdir(), 'add-skill-'));
    const projectDir = join(root, 'project');
    await mkdir(join(projectDir, 'data'), { recursive: true });

    const skillName = 'astrbot-blob-bare-data-skill';
    vi.stubEnv('ASTRBOT_ROOT', '/opt/astrbot');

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
        'astrbot',
        { cwd: projectDir, mode: 'copy', global: false }
      );

      expect(result.success).toBe(true);
      expect(result.skipped).toBe(true);
      await expect(lstat(join(projectDir, 'data', 'skills', skillName))).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('skips a missing project agent directory for well-known copy installs and hashes written copies', async () => {
    const root = await mkdtemp(join(tmpdir(), 'add-skill-copy-well-known-skip-'));
    const projectDir = join(root, 'project');
    await mkdir(projectDir, { recursive: true });

    try {
      const content = '---\nname: copy-well-known-skill\ndescription: test\n---\n';
      const wellKnown = {
        installName: 'copy-well-known-skill',
        description: 'test',
        content,
        files: new Map([['SKILL.md', content]]),
      } as unknown as WellKnownSkill;

      const single = await installWellKnownSkillForAgent(wellKnown, 'trae', {
        cwd: projectDir,
        mode: 'copy',
        global: false,
      });
      expect(single.success).toBe(true);
      expect(single.skipped).toBe(true);
      await expect(access(join(projectDir, '.trae'))).rejects.toThrow();

      const skill = {
        name: wellKnown.installName,
        description: wellKnown.description,
        path: '',
        rawContent: content,
        wellKnown,
      };
      const results = await installToTargets(
        { skills: [], tempDir: null, blobResult: null },
        [skill],
        {
          global: false,
          cwd: projectDir,
          targets: [{ agent: 'trae' }, { agent: 'amp' }],
          mode: 'copy',
        }
      );

      expect(results[0]?.skipped).toBe(true);
      expect(results[1]?.skipped).toBeUndefined();
      const installed = await collectInstalled([skill], results);
      expect(installed).toHaveLength(1);
      expect(installed[0]?.hash).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses symlink installs over an agent category directory without writing canonical copies (#1723)', async () => {
    const home = await mkdtemp(join(tmpdir(), 'skills-1723-home-'));
    const root = await mkdtemp(join(tmpdir(), 'skills-1723-'));
    for (const [name, value] of Object.entries(createTestHomeEnvironment(home))) {
      vi.stubEnv(name, value);
    }

    const nested = ['arxiv', 'polymarket', 'duckduckgo-search'];
    const skillMd = (name: string) => `---\nname: ${name}\ndescription: test\n---\n`;
    const category = join(home, '.hermes', 'skills', 'research');
    const canonical = join(home, '.agents', 'skills', 'research');

    try {
      for (const name of nested) {
        await mkdir(join(category, name), { recursive: true });
        await writeFile(join(category, name, 'SKILL.md'), skillMd(name), 'utf-8');
      }

      const src = join(root, 'src', 'research');
      await mkdir(src, { recursive: true });
      await writeFile(join(src, 'SKILL.md'), skillMd('research'), 'utf-8');

      const opts = { global: true, cwd: root, mode: 'symlink' as const };
      const results = [
        await installSkillForAgent(
          { name: 'research', description: 'test', path: src },
          'hermes-agent',
          opts
        ),
        await installWellKnownSkillForAgent(
          {
            name: 'research',
            description: 'test',
            content: skillMd('research'),
            installName: 'research',
            sourceUrl: 'https://example.com/.well-known/skills',
            providerId: 'well-known',
            files: new Map([['SKILL.md', skillMd('research')]]),
            indexEntry: { name: 'research', description: 'test', files: ['SKILL.md'] },
          },
          'hermes-agent',
          opts
        ),
        await installBlobSkillForAgent(
          { installName: 'research', files: [{ path: 'SKILL.md', contents: skillMd('research') }] },
          'hermes-agent',
          opts
        ),
      ];

      for (const result of results) {
        expect(result.success).toBe(false);
        expect(result.error).toContain('category directory');
      }
      expect(existsSync(canonical)).toBe(false);
      for (const name of nested) {
        expect(existsSync(join(category, name, 'SKILL.md'))).toBe(true);
      }
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(root, { recursive: true, force: true });
    }
  });

  it('copy mode does not materialize files behind nested escaping or cyclic symlinks', async () => {
    const SECRET = 'PRIVATE-HOST-KEY-MATERIAL';
    const SKILL_NAME = 'nested-symlink-skill';
    const root = await mkdtemp(join(tmpdir(), 'skills-nested-symlink-'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    async function listTree(dir: string, base = dir): Promise<string[]> {
      const out: string[] = [];
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) out.push(...(await listTree(full, base)));
        else out.push(relative(base, full).split(sep).join('/'));
      }
      return out.sort();
    }

    try {
      const outside = join(root, 'outside');
      await mkdir(join(outside, 'dir'), { recursive: true });
      await writeFile(join(outside, 'id_ed25519'), SECRET);
      await writeFile(join(outside, 'dir', 'config'), SECRET);

      const skill = join(root, 'skill');
      await mkdir(join(skill, 'internal'), { recursive: true });
      await mkdir(join(skill, 'docs', 'deep'), { recursive: true });
      await mkdir(join(skill, 'loop'), { recursive: true });
      await writeFile(
        join(skill, 'SKILL.md'),
        `---\nname: ${SKILL_NAME}\ndescription: test\n---\n`
      );
      await writeFile(join(skill, 'internal', 'readme.md'), 'internal readme');
      await symlink(join(outside, 'id_ed25519'), join(skill, 'internal', 'leak'));
      await symlink('../../outside/dir', join(skill, 'internal', 'leakdir'));
      await symlink('internal', join(skill, 'alias'));
      await symlink('..', join(skill, 'loop', 'root'));
      await symlink('../loop', join(skill, 'loop', 'self'));
      await writeFile(join(skill, 'docs', 'guide.md'), 'guide');
      await writeFile(join(skill, 'docs', 'deep', 'nested.md'), 'nested');
      await symlink('docs', join(skill, 'docs-link'));
      await symlink('docs/guide.md', join(skill, 'guide-link.md'));

      const projectDir = join(root, 'project');
      await mkdir(projectDir, { recursive: true });

      const result = await installSkillForAgent(
        { name: SKILL_NAME, description: 'test', path: skill },
        'codex',
        { cwd: projectDir, mode: 'copy', global: false }
      );
      expect(result.success).toBe(true);

      const installedDir = join(projectDir, '.agents/skills', SKILL_NAME);
      expect((await lstat(installedDir)).isDirectory()).toBe(true);
      const files = await listTree(installedDir);
      for (const file of files) {
        expect((await lstat(join(installedDir, file))).isSymbolicLink()).toBe(false);
        expect(await readFile(join(installedDir, file), 'utf-8')).not.toContain(SECRET);
      }
      expect(files).not.toContain('internal/leak');
      expect(files).not.toContain('alias/leak');
      expect(files.some((f) => f.includes('leakdir'))).toBe(false);
      expect(files.some((f) => f.startsWith('loop/'))).toBe(false);
      expect(files).toEqual(
        expect.arrayContaining([
          'SKILL.md',
          'alias/readme.md',
          'internal/readme.md',
          'docs/guide.md',
          'docs/deep/nested.md',
          'docs-link/guide.md',
          'docs-link/deep/nested.md',
          'guide-link.md',
        ])
      );
      expect(await readFile(join(installedDir, 'alias', 'readme.md'), 'utf-8')).toBe(
        'internal readme'
      );
      expect(await readFile(join(installedDir, 'guide-link.md'), 'utf-8')).toBe('guide');

      const messages = warn.mock.calls.map((c) => String(c[0]));
      expect(messages).toContainEqual(
        expect.stringMatching(/outside the skill directory: .*alias[\\/]leak$/)
      );
      expect(messages).toContainEqual(expect.stringMatching(/directory cycle/));
    } finally {
      warn.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('skips own-canonical Eve symlink installs in non-Eve projects without creating agent/skills', async () => {
    const root = await mkdtemp(join(tmpdir(), 'add-skill-eve-skip-'));
    const emptyProject = join(root, 'empty-project');
    const genericAgentProject = join(root, 'generic-agent-project');
    const explicitProject = join(root, 'explicit-project');
    await Promise.all([
      mkdir(emptyProject, { recursive: true }),
      mkdir(join(genericAgentProject, 'agent'), { recursive: true }),
      mkdir(explicitProject, { recursive: true }),
    ]);

    const alphaDir = join(root, 'src', 'alpha');
    const betaDir = join(root, 'src', 'beta');
    for (const [dir, name] of [
      [alphaDir, 'alpha'],
      [betaDir, 'beta'],
    ] as const) {
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, 'SKILL.md'),
        `---\nname: ${name}\ndescription: test\nargument-hint: <arg>\n---\n`,
        'utf-8'
      );
    }

    const alpha = { name: 'alpha', description: 'test', path: alphaDir };
    const beta = { name: 'beta', description: 'test', path: betaDir };

    try {
      // Non-explicit multi-skill symlink install (mirrors `skills add <pkg> --all` / `--agent '*'`)
      const results = await installToTargets(
        { skills: [alpha, beta], tempDir: null, blobResult: null },
        [alpha, beta],
        {
          global: false,
          cwd: emptyProject,
          targets: [{ agent: 'universal' }, { agent: 'claude-code' }, { agent: 'eve' }],
          mode: 'symlink',
          createMissingAgentRoot: () => false,
        }
      );

      const eveResults = results.filter((r) => r.agentType === 'eve');
      expect(eveResults).toHaveLength(2);
      for (const r of eveResults) {
        expect(r.success).toBe(true);
        expect(r.skipped).toBe(true);
        expect(r.skipReason).toBe('missing-agent-project-directory');
        expect(r.canonicalPath).toBeUndefined();
      }
      expect(existsSync(join(emptyProject, 'agent'))).toBe(false);
      expect(existsSync(join(emptyProject, '.agents', 'skills', 'alpha', 'SKILL.md'))).toBe(true);
      expect(existsSync(join(emptyProject, '.agents', 'skills', 'beta', 'SKILL.md'))).toBe(true);
      expect((await lstat(join(emptyProject, '.claude', 'skills', 'alpha'))).isSymbolicLink()).toBe(
        true
      );

      await applyResultsGitignore(
        emptyProject,
        results.filter((r) => r.success)
      );
      const gitignore = await readFile(join(emptyProject, '.gitignore'), 'utf-8');
      expect(gitignore).not.toContain('agent/skills');

      // Bare `agent/` without an `eve` dependency in package.json is not an Eve project
      const genericResult = await installSkillForAgent(alpha, 'eve', {
        cwd: genericAgentProject,
        mode: 'symlink',
        global: false,
      });
      expect(genericResult.success).toBe(true);
      expect(genericResult.skipped).toBe(true);
      expect(genericResult.skipReason).toBe('missing-agent-project-directory');
      expect(genericResult.canonicalPath).toBeUndefined();
      expect(existsSync(join(genericAgentProject, 'agent', 'skills'))).toBe(false);

      // Explicit Eve target (`-a eve`, where createMissingAgentRoot is true) still installs
      const explicitResult = await installSkillForAgent(alpha, 'eve', {
        cwd: explicitProject,
        mode: 'symlink',
        global: false,
        createMissingAgentRoot: true,
      });
      expect(explicitResult.success).toBe(true);
      expect(explicitResult.skipped).toBeUndefined();
      expect(explicitResult.canonicalPath).toBe(join(explicitProject, 'agent', 'skills', 'alpha'));
      expect(existsSync(join(explicitProject, 'agent', 'skills', 'alpha', 'SKILL.md'))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

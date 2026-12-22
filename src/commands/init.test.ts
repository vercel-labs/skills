import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli, runCliOutput, stripLogo } from '../utils/test-utils.ts';

describe('init command', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `skills-test-${Date.now()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('uses the last directory as the skill name but keeps the full relative path in instructions', () => {
    const dir = join('.agents', 'skills', 'my-skill');
    const output = stripLogo(runCliOutput(['init', dir], testDir));
    const content = readFileSync(join(testDir, dir, 'SKILL.md'), 'utf-8');

    expect(content).toContain('name: my-skill\n');
    expect(content).toContain('# my-skill\n');
    expect(output).toContain('https://example.com/.agents/skills/my-skill/SKILL.md');
  });

  it('creates the skill at the requested absolute path', () => {
    const dir = join(realpathSync(testDir), 'my-skill');
    const output = stripLogo(runCliOutput(['init', dir], testDir));

    expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toContain('name: my-skill\n');
    expect(output).toContain('Edit my-skill/SKILL.md');
  });

  it('rejects absolute destinations outside the working directory', () => {
    const cwd = join(testDir, 'project');
    mkdirSync(cwd);
    const outside = join(testDir, 'outside');
    expect(runCli(['init', outside], cwd).exitCode).toBe(1);
    expect(existsSync(outside)).toBe(false);
  });

  it('uses the current directory name for an explicit dot', () => {
    runCliOutput(['init', '.'], testDir);
    const content = readFileSync(join(testDir, 'SKILL.md'), 'utf-8');
    expect(content).toContain(`name: ${basename(testDir)}\n`);
  });

  it('should initialize a skill and create SKILL.md', () => {
    const output = stripLogo(runCliOutput(['init', 'my-test-skill'], testDir));
    expect(output).toMatchInlineSnapshot(`
      "Initialized skill: my-test-skill

      Created:
        my-test-skill/SKILL.md

      Next steps:
        1. Edit my-test-skill/SKILL.md to define your skill instructions
        2. Update the name and description in the frontmatter

      Publishing:
        GitHub:  Push to a repo, then npx skills add <owner>/<repo>
        URL:     Host the file, then npx skills add https://example.com/my-test-skill/SKILL.md

      Browse existing skills for inspiration at https://skills.sh/

      "
    `);

    const skillPath = join(testDir, 'my-test-skill', 'SKILL.md');
    expect(existsSync(skillPath)).toBe(true);

    const content = readFileSync(skillPath, 'utf-8');
    expect(content).toMatchInlineSnapshot(`
      "---
      name: my-test-skill
      description: A brief description of what this skill does
      ---

      # my-test-skill

      Instructions for the agent to follow when this skill is activated.

      ## When to use

      Describe when this skill should be used.

      ## Instructions

      1. First step
      2. Second step
      3. Additional steps as needed
      "
    `);
  });
});

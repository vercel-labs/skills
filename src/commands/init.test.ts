import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { basename, join, parse } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { diagnostics } from '../diagnostics.ts';
import { runCliOutput, stripAnsi, stripLogo } from '../utils/test-utils.ts';
import { runInit } from './init.ts';

function runInitInCwd(args: string[], cwd: string): string {
  const lines: string[] = [];
  const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(cwd);
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
    lines.push(parts.map(String).join(' '));
  });
  try {
    runInit(args);
  } finally {
    cwdSpy.mockRestore();
    logSpy.mockRestore();
  }
  return stripAnsi(lines.join('\n'));
}

describe('init command', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'skills-test-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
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

  it('encodes each publishing URL segment while keeping local paths literal', () => {
    const dir = 'docs #1/my%23skill';
    const output = runInitInCwd([dir], testDir);
    expect(existsSync(join(testDir, dir, 'SKILL.md'))).toBe(true);
    expect(output).toContain(`Edit ${dir}/SKILL.md`);
    expect(output).toContain('https://example.com/docs%20%231/my%2523skill/SKILL.md');

    // Windows disallows question marks in file names.
    if (process.platform !== 'win32') {
      const outside = join(testDir, 'other?skill');
      const outsideOutput = runInitInCwd([outside], join(testDir, 'docs #1'));
      expect(outsideOutput).toContain('https://example.com/other%3Fskill/SKILL.md');
    }
  });

  it('resolves absolute paths inside and outside the working directory', () => {
    const cwd = join(testDir, 'project');
    mkdirSync(cwd);

    const inside = join(cwd, 'my-skill');
    const insideOutput = runInitInCwd([inside], cwd);
    expect(readFileSync(join(inside, 'SKILL.md'), 'utf-8')).toContain('name: my-skill\n');
    expect(insideOutput).toContain('Edit my-skill/SKILL.md');
    expect(insideOutput).toContain('https://example.com/my-skill/SKILL.md');

    const outside = join(testDir, 'outside');
    const outsideFile = join(outside, 'SKILL.md');
    const outsideOutput = runInitInCwd([outside], cwd);
    expect(readFileSync(outsideFile, 'utf-8')).toContain('name: outside\n');
    expect(outsideOutput).toContain(`Edit ${outsideFile}`);
    expect(outsideOutput).toContain('https://example.com/outside/SKILL.md');
    expect(runInitInCwd([outside], cwd)).toContain(`Skill already exists at ${outsideFile}`);
  });

  it('rejects root paths that have no skill directory name', () => {
    const root = parse(testDir).root;
    for (const [args, cwd] of [
      [['/'], testDir],
      [[root], testDir],
      [[], root],
    ] as const) {
      let caught: unknown;
      try {
        runInitInCwd([...args], cwd);
      } catch (error) {
        caught = error;
      }
      expect(diagnostics.SKILLS_INVALID_OPTION_VALUE.is(caught)).toBe(true);
    }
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

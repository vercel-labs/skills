import { execFileSync } from 'child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agents } from '../../agents/definitions.ts';
import { isInternalSkill, matchSkillExclusions } from '../../skills/discovery.ts';
import { runCli, stripAnsi } from '../../utils/test-utils.ts';
import { parseAddOptions } from './add.ts';
import { buildSummaryPathLines, formatProjectExclusivePromptMessage } from './output.ts';
import { getLockSource, getProjectLockSourceUrl } from './pipeline.ts';
import { finalizeTargetAgents, type InstallTarget } from './targets.ts';

function countPathLinesForSkill(text: string, skillName: string): number {
  return (
    text.match(new RegExp(`→ .*${skillName.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}`, 'g')) || []
  ).length;
}

const noDetectedAgentEnv = {
  AI_AGENT: '',
  ANTIGRAVITY_AGENT: '',
  AUGMENT_AGENT: '',
  CLAUDE_CODE: '',
  CLAUDE_CODE_IS_COWORK: '',
  CLAUDECODE: '',
  CODEX_CI: '',
  CODEX_SANDBOX: '',
  CODEX_THREAD_ID: '',
  COPILOT_ALLOW_ALL: '',
  COPILOT_GITHUB_TOKEN: '',
  COPILOT_MODEL: '',
  CURSOR_AGENT: '',
  CURSOR_EXTENSION_HOST_ROLE: '',
  CURSOR_TRACE_ID: '',
  GEMINI_CLI: '',
  OPENCODE_CLIENT: '',
  REPL_ID: '',
};

describe('add command', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `skills-add-test-${Date.now()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  function createSkillFixture(names: string[]) {
    const sourceDir = join(testDir, 'source');
    const projectDir = join(testDir, 'project');
    for (const [index, name] of names.entries()) {
      const dir = join(sourceDir, 'skills', `candidate-${index}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'SKILL.md'), `---\nname: '${name}'\ndescription: Test\n---\n`);
    }
    mkdirSync(projectDir, { recursive: true });
    return { sourceDir, projectDir };
  }

  it('rejects distinct names that share a folder before installing any skill', () => {
    const { sourceDir, projectDir } = createSkillFixture(['other', 'Code Review', 'code-review']);
    const result = runCli(['add', sourceDir, '--skill', '*', '-a', 'universal', '-y'], projectDir);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('Code Review');
    expect(result.stdout).toContain('code-review');
    expect(existsSync(join(projectDir, '.agents/skills/other'))).toBe(false);
    expect(existsSync(join(projectDir, '.agents/skills/code-review'))).toBe(false);
    expect(existsSync(join(projectDir, 'skills-lock.json'))).toBe(false);
  });

  it('rejects duplicate names before writing only when config sets duplicates: error', () => {
    const { sourceDir, projectDir } = createSkillFixture(['twin', 'twin', 'solo']);
    const add = (...args: string[]) =>
      runCli(['add', sourceDir, '-a', 'universal', '-y', ...args], projectDir);
    writeFileSync(join(projectDir, 'skills.config.yaml'), 'duplicates: error\n');

    for (const args of [[], ['--skill', 'twin'], ['--skill', 'twin', '--rename', 'other']]) {
      const rejected = add(...args);
      expect(rejected.exitCode).toBe(1);
      expect(rejected.stdout).toContain('twin: skills/candidate-0, skills/candidate-1');
      expect(readdirSync(projectDir)).toEqual(['skills.config.yaml']);
    }

    const listed = add('--list');
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout).toContain('Found 2 skills');

    expect(add('--skill', 'solo').exitCode).toBe(0);
    expect(readdirSync(join(projectDir, '.agents/skills'))).toEqual(['solo']);

    expect(add('--no-config').exitCode).toBe(0);
    expect(existsSync(join(projectDir, '.agents/skills/twin/SKILL.md'))).toBe(true);
  });

  it('removes the temporary clone when config rejects the install', () => {
    const { sourceDir, projectDir } = createSkillFixture(['twin', 'twin']);
    const temp = join(testDir, 'temp');
    mkdirSync(temp);
    writeFileSync(join(projectDir, 'skills.config.yaml'), 'duplicates: error\n');
    const git = (...args: string[]) => execFileSync('git', ['-C', sourceDir, ...args]);
    git('init', '-q');
    git('add', '-A');
    git(
      ...['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid'],
      ...['-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture']
    );

    const result = runCli(
      ['add', pathToFileURL(sourceDir).href, '-a', 'universal', '-y'],
      projectDir,
      { TMPDIR: temp, TEMP: temp, TMP: temp }
    );

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('SKILLS_DUPLICATE_SKILL_NAME');
    expect(readdirSync(temp).filter((name) => name.startsWith('skills-'))).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    'rejects selected skills containing symlinks before writing when config sets symlinks: reject',
    () => {
      const { sourceDir, projectDir } = createSkillFixture(['linked', 'plain']);
      const linkedDir = join(sourceDir, 'skills', 'candidate-0');
      mkdirSync(join(linkedDir, 'docs'));
      symlinkSync('../SKILL.md', join(linkedDir, 'docs', 'inside.md'));
      symlinkSync(projectDir, join(linkedDir, 'out\nside'));
      const add = (...args: string[]) =>
        runCli(['add', sourceDir, '-a', 'universal', '-y', ...args], projectDir);
      writeFileSync(join(projectDir, 'skills.config.yaml'), 'symlinks: reject\n');

      const rejected = add();
      expect(rejected.exitCode).toBe(1);
      expect(rejected.stdout).toContain('linked: docs/inside.md');
      expect(rejected.stdout).toContain('linked: out side');
      expect(readdirSync(projectDir)).toEqual(['skills.config.yaml']);

      expect(add('--skill', 'plain').exitCode).toBe(0);
      expect(readdirSync(join(projectDir, '.agents/skills'))).toEqual(['plain']);
    }
  );

  it('keeps the installed skill when a later add targets the same folder', () => {
    const { sourceDir, projectDir } = createSkillFixture(['Code Review', 'code-review']);

    const add = (name: string) =>
      runCli(['add', sourceDir, '--skill', name, '-a', 'universal', '-y'], projectDir);

    expect(add('Code Review').exitCode).toBe(0);
    const file = join(projectDir, '.agents/skills/code-review/SKILL.md');
    const lock = join(projectDir, 'skills-lock.json');
    const before = readFileSync(lock, 'utf8');
    const installed = readFileSync(file, 'utf8');

    expect(add('code-review').exitCode).toBe(1);
    expect(readFileSync(file, 'utf8')).toBe(installed);
    expect(readFileSync(lock, 'utf8')).toBe(before);

    writeFileSync(lock, '{not valid json');
    const batch = runCli(
      ['add', sourceDir, '--skill', '*', '-a', 'universal', '-y', '--no-lockfile'],
      projectDir
    );
    expect(batch.exitCode).toBe(1);
    expect(batch.stdout).toContain('SKILLS_INSTALL_NAME_COLLISION');
    expect(readFileSync(lock, 'utf8')).toBe('{not valid json');
  });

  it('installs and locks only the skills left by a comma-separated exclusion', () => {
    const { sourceDir, projectDir } = createSkillFixture(['alpha', 'skip-one', 'skip-two']);

    const result = runCli(
      [
        'add',
        sourceDir,
        '--skill',
        '*',
        '--agent',
        'universal',
        '-y',
        '--exclude=skip-one,skip-two',
      ],
      projectDir
    );

    expect(result.exitCode).toBe(0);
    expect(existsSync(join(projectDir, '.agents/skills/alpha/SKILL.md'))).toBe(true);
    expect(existsSync(join(projectDir, '.agents/skills/skip-one'))).toBe(false);
    expect(existsSync(join(projectDir, '.agents/skills/skip-two'))).toBe(false);
    const lock = JSON.parse(readFileSync(join(projectDir, 'skills-lock.json'), 'utf8'));
    expect(Object.keys(lock.skills)).toEqual(['alpha']);
  });

  it('does not write files or a lock when all discovered skills are excluded', () => {
    const { sourceDir, projectDir } = createSkillFixture(['alpha']);

    const result = runCli(
      ['add', sourceDir, '--skill', '*', '--exclude', '*', '--agent', 'universal', '-y'],
      projectDir
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('excluded');
    expect(existsSync(join(projectDir, '.agents/skills'))).toBe(false);
    expect(existsSync(join(projectDir, 'skills-lock.json'))).toBe(false);
  });

  it('keeps explicitly selected exclusions out of the installation and reports them in JSON', () => {
    const { sourceDir, projectDir } = createSkillFixture(['alpha', 'beta']);

    const result = runCli(
      [
        'add',
        sourceDir,
        '--skill',
        'alpha',
        'beta',
        '--exclude',
        'alpha',
        '--agent',
        'universal',
        '-y',
        '--json',
      ],
      projectDir
    );

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'alpha',
          status: 'skipped',
          reason: 'Excluded by --exclude',
        }),
      ])
    );
    expect(existsSync(join(projectDir, '.agents/skills/alpha'))).toBe(false);
    expect(existsSync(join(projectDir, '.agents/skills/beta/SKILL.md'))).toBe(true);
  });

  it.each(['alpha', '*'])(
    'still fails JSON mode for an absent skill with --exclude %s',
    (exclude) => {
      const { sourceDir, projectDir } = createSkillFixture(['alpha', 'beta']);

      const result = runCli(
        [
          'add',
          sourceDir,
          '--skill',
          'alpha',
          'beta',
          'missing',
          '--exclude',
          exclude,
          '--agent',
          'universal',
          '-y',
          '--json',
        ],
        projectDir
      );

      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'alpha',
            status: 'skipped',
            reason: 'Excluded by --exclude',
          }),
          expect.objectContaining({
            name: 'missing',
            status: 'skipped',
            reason: 'No matching skill found in source',
          }),
        ])
      );
      expect(existsSync(join(projectDir, '.agents/skills/beta/SKILL.md'))).toBe(exclude !== '*');
    }
  );

  it('does not replace an excluded exact match with a slug match', () => {
    const { sourceDir, projectDir } = createSkillFixture(['foo bar', 'foo-bar']);

    const result = runCli(
      [
        'add',
        sourceDir,
        '--skill',
        'foo bar',
        '--exclude',
        'foo *',
        '--agent',
        'universal',
        '-y',
        '--json',
      ],
      projectDir
    );

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([
      { name: 'foo bar', status: 'skipped', reason: 'Excluded by --exclude' },
    ]);
    expect(existsSync(join(projectDir, 'skills-lock.json'))).toBe(false);
  });

  it('excludes only the literal skill when an exclusion also looks like a glob', () => {
    const { sourceDir, projectDir } = createSkillFixture(['core[api]', 'corea']);

    const result = runCli(
      ['add', sourceDir, '--exclude', 'core[api]', '--agent', 'universal', '-y'],
      projectDir
    );

    expect(result.exitCode).toBe(0);
    const lock = JSON.parse(readFileSync(join(projectDir, 'skills-lock.json'), 'utf8'));
    expect(Object.keys(lock.skills)).toEqual(['corea']);
  });

  it.each([
    ['--skill', 'draft-{one\\,two,three}', ['draft-three', 'draft-two']],
    ['--exclude', 'draft-{one\\,two,three}', ['draft-one', 'draft-one,two']],
    ['--skill', 'draft-@(one,two|three)', ['draft-one,two', 'draft-three']],
    ['--exclude', 'draft-@(one,two|three)', ['draft-one', 'draft-two']],
  ] as const)('uses Node glob rules for %s %s', (flag, pattern, expected) => {
    const { sourceDir, projectDir } = createSkillFixture([
      'draft-one',
      'draft-one,two',
      'draft-two',
      'draft-three',
    ]);

    const result = runCli(
      ['add', sourceDir, flag, pattern, '--agent', 'universal', '-y'],
      projectDir
    );

    expect(result.exitCode).toBe(0);
    const lock = JSON.parse(readFileSync(join(projectDir, 'skills-lock.json'), 'utf8'));
    expect(Object.keys(lock.skills).sort()).toEqual(expected);
  });

  it('applies exclusions when --all selects every skill and agent', () => {
    const { sourceDir, projectDir } = createSkillFixture(['alpha', 'beta']);

    const result = runCli(['add', sourceDir, '--all', '--exclude', 'beta'], projectDir);

    expect(result.exitCode).toBe(0);
    const lock = JSON.parse(readFileSync(join(projectDir, 'skills-lock.json'), 'utf8'));
    expect(Object.keys(lock.skills)).toEqual(['alpha']);
    expect(existsSync(join(projectDir, '.agents/skills/beta'))).toBe(false);
  });

  it('excludes names from the available skill listing', () => {
    const { sourceDir, projectDir } = createSkillFixture(['alpha', 'beta']);

    const result = runCli(['add', sourceDir, '--list', '--exclude', 'beta'], projectDir);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('alpha');
    expect(result.stdout).not.toContain('beta');
    expect(existsSync(join(projectDir, 'skills-lock.json'))).toBe(false);
  });

  it('should show error when no source provided', () => {
    const result = runCli(['add'], testDir);
    expect(result.stdout).toContain('ERROR');
    expect(result.stdout).toContain('Missing required argument: source');
    expect(result.exitCode).toBe(1);
  });

  it('keeps successful non-interactive adds quiet and sends errors to stderr', () => {
    const sourceDir = join(testDir, 'source');
    const projectDir = join(testDir, 'project');
    mkdirSync(sourceDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(sourceDir, 'SKILL.md'), '---\nname: alpha\ndescription: Test\n---\n');

    const added = runCli(['add', sourceDir, '-a', 'universal', '-y', '--quiet'], projectDir);
    expect(added.exitCode).toBe(0);
    expect(added.stdout).toBe('');
    expect(added.stderr).toBe('');
    expect(existsSync(join(projectDir, '.agents/skills/alpha/SKILL.md'))).toBe(true);

    const failed = runCli(['add', join(testDir, 'missing'), '-y', '-q'], projectDir);
    expect(failed.exitCode).toBe(1);
    expect(failed.stdout).toBe('');
    expect(failed.stderr).toContain('SKILLS_LOCAL_PATH_NOT_FOUND');

    const missingSource = runCli(['add', '--quiet'], projectDir);
    expect(missingSource.exitCode).toBe(1);
    expect(missingSource.stdout).toBe('');
    expect(missingSource.stderr).toContain('SKILLS_MISSING_ARGUMENT');
  });

  it('rejects quiet mode when explicit listing or JSON output is requested', () => {
    const sourceDir = join(testDir, 'source');
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(join(sourceDir, 'SKILL.md'), '---\nname: alpha\ndescription: Test\n---\n');

    const listing = runCli(['add', sourceDir, '--list', '-q'], testDir);
    expect(listing.exitCode).toBe(1);
    expect(listing.stdout).toBe('');
    expect(listing.stderr).toContain('SKILLS_INVALID_OPTION_VALUE');

    const json = runCli(['add', sourceDir, '--json', '-q'], testDir);
    expect(json.exitCode).toBe(1);
    expect(JSON.parse(json.stdout)).toEqual([expect.objectContaining({ status: 'failed' })]);
    expect(json.stderr).toContain('SKILLS_INVALID_OPTION_VALUE');
  });

  it('special-cases notion and requires the ntn CLI', () => {
    const result = runCli(['add', 'notion', '--list'], testDir, {
      PATH: join(testDir, 'missing-bin'),
    });

    expect(result.stdout).toContain('Notion CLI (ntn) is required');
    const docsLine = result.stdout
      .split('\n')
      .find((line) => line.includes('https://developers.notion.com/cli/get-started/overview'));
    // clack draws an ASCII gutter on Windows when CI is unset, which runCli ensures
    expect(docsLine?.replace(/^\s*[│|]?\s*/, '')).toBe(
      'https://developers.notion.com/cli/get-started/overview'
    );
    expect(result.stdout).toContain('ntn login');
    expect(result.stdout).not.toContain('Cloning repository');
    expect(result.exitCode).toBe(1);
  });

  it('should list skills from local path with --list flag', () => {
    // Create a test skill
    const skillDir = join(testDir, 'test-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---
name: test-skill
description: A test skill for testing
---

# Test Skill

This is a test skill.
`
    );

    const result = runCli(['add', testDir, '--list'], testDir);
    expect(result.stdout).toContain('test-skill');
    expect(result.stdout).toContain('A test skill for testing');
    expect(result.exitCode).toBe(0);
  });

  it('should show no skills found for empty directory', () => {
    const result = runCli(['add', testDir, '-y'], testDir);
    expect(result.stdout).toContain('No skills found');
    expect(result.stdout).toContain('No valid skills found');
    expect(result.exitCode).toBe(1);
  });

  it('does not install into a bare data/ folder with --all (#1356)', () => {
    const skillDir = join(testDir, 'skills', 'my-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---
name: my-skill
description: My test skill
---
`
    );
    const projectDir = join(testDir, 'project');
    mkdirSync(join(projectDir, 'data'), { recursive: true });

    const result = runCli(['add', testDir, '--all'], projectDir);
    expect(result.exitCode).toBe(0);
    expect(existsSync(join(projectDir, '.agents', 'skills', 'my-skill', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(projectDir, 'data', 'skills'))).toBe(false);
  });

  it('records a global install from a local path in the global skill lock', () => {
    const skillDir = join(testDir, 'skills', 'my-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---
name: my-skill
description: My test skill
---

# My Skill

Instructions here.
`
    );

    const home = join(testDir, 'home');
    mkdirSync(home, { recursive: true });
    const targetDir = join(testDir, 'project');
    mkdirSync(targetDir, { recursive: true });

    const result = runCli(['add', testDir, '-y', '-g', '--agent', 'claude-code'], targetDir, {
      HOME: home,
      USERPROFILE: home,
    });
    expect(result.exitCode).toBe(0);

    const lockPath = join(home, '.local', 'state', 'skills', '.skill-lock.json');
    expect(existsSync(lockPath)).toBe(true);
    const lock = JSON.parse(readFileSync(lockPath, 'utf-8'));
    expect(lock.skills['my-skill']).toBeDefined();
    expect(lock.skills['my-skill'].sourceType).toBe('local');
    expect(lock.skills['my-skill'].source).toBe(testDir);
  });

  it('skips an agent whose install path is a category directory (#1723)', () => {
    const sourceDir = join(testDir, 'source');
    mkdirSync(join(sourceDir, 'skills', 'research'), { recursive: true });
    writeFileSync(
      join(sourceDir, 'skills', 'research', 'SKILL.md'),
      '---\nname: research\ndescription: A flat research skill\n---\n\n# Research\n'
    );

    const projectDir = join(testDir, 'project');
    const isolatedHome = join(testDir, 'home');
    const category = join(isolatedHome, '.hermes', 'skills', 'research');
    for (const nested of ['arxiv', 'polymarket']) {
      mkdirSync(join(category, nested), { recursive: true });
      writeFileSync(join(category, nested, 'SKILL.md'), `---\nname: ${nested}\n---\n`);
    }
    mkdirSync(projectDir, { recursive: true });

    const result = runCli(
      ['add', sourceDir, '-y', '-g', '--agent', 'hermes-agent', 'claude-code'],
      projectDir,
      {
        ...noDetectedAgentEnv,
        HOME: isolatedHome,
        USERPROFILE: isolatedHome,
      }
    );

    expect(result.exitCode).toBe(0);
    // clack wraps long note lines, so drop the box borders before matching.
    expect(result.stdout.replace(/[\s│|]+/g, ' ')).toContain(
      'conflicts with category: Hermes Agent (research/ contains arxiv, polymarket)'
    );
    expect(result.stdout).toMatch(/symlink: Claude Code\s/);
    expect(result.stdout).not.toMatch(/(symlink|copy):.*Hermes Agent/);
    expect(result.stdout).not.toContain('overwrites:');
    expect(result.stdout).not.toContain('Failed to install');
    expect(result.stderr).toContain('Move or rename the category directory');

    // The other agent still gets the skill.
    expect(existsSync(join(isolatedHome, '.claude', 'skills', 'research', 'SKILL.md'))).toBe(true);
    // The category and its nested skills are untouched.
    expect(existsSync(join(category, 'arxiv', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(category, 'polymarket', 'SKILL.md'))).toBe(true);
  });

  it('reports a skipped project symlink for an automatically selected agent', () => {
    const sourceDir = join(testDir, 'source');
    const skillDir = join(sourceDir, 'skills', 'trae-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---
name: trae-skill
description: A Trae test skill
---

# Trae Skill
`
    );

    const projectDir = join(testDir, 'project');
    const isolatedHome = join(testDir, 'home');
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(join(isolatedHome, '.trae'), { recursive: true });

    const result = runCli(['add', sourceDir, '-y'], projectDir, {
      ...noDetectedAgentEnv,
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
    });

    expect(result.exitCode).toBe(0);
    expect(existsSync(join(projectDir, '.trae'))).toBe(false);
    expect(result.stdout).toContain('skipped: Trae (project directory not found)');
  });

  it('targets only Claude Code when AI_AGENT carries a Claude Code version (#2845)', () => {
    const sourceDir = join(testDir, 'source');
    const skillDir = join(sourceDir, 'skills', 'claude-version-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---
name: claude-version-skill
description: A versioned AI_AGENT test skill
---

# Claude Version Skill
`
    );

    const projectDir = join(testDir, 'project');
    const isolatedHome = join(testDir, 'home');
    mkdirSync(join(projectDir, '.claude'), { recursive: true });
    mkdirSync(join(isolatedHome, '.claude'), { recursive: true });
    mkdirSync(join(isolatedHome, '.trae'), { recursive: true });

    const result = runCli(['add', sourceDir, '-y'], projectDir, {
      ...noDetectedAgentEnv,
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      AI_AGENT: 'claude-code_2-1-326_agent',
    });

    expect(result.exitCode).toBe(0);
    expect(existsSync(join(projectDir, '.claude/skills/claude-version-skill/SKILL.md'))).toBe(true);
    expect(result.stdout).not.toContain('Trae');
  });

  it('reports a skipped project copy for an automatically selected agent (#2058)', () => {
    const sourceDir = join(testDir, 'source');
    const skillDir = join(sourceDir, 'skills', 'trae-copy-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---
name: trae-copy-skill
description: A Trae copy test skill
---

# Trae Copy Skill
`
    );

    const projectDir = join(testDir, 'project');
    const isolatedHome = join(testDir, 'home');
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(join(isolatedHome, '.trae'), { recursive: true });

    const result = runCli(['add', sourceDir, '-y', '--copy'], projectDir, {
      ...noDetectedAgentEnv,
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
    });

    expect(result.exitCode).toBe(0);
    expect(existsSync(join(projectDir, '.trae'))).toBe(false);
    expect(existsSync(join(projectDir, '.agents/skills/trae-copy-skill/SKILL.md'))).toBe(true);
    expect(result.stdout).toContain('skipped: Trae (project directory not found)');
  });

  it('reports the written path for a copy install with a skipped agent in JSON', () => {
    const sourceDir = join(testDir, 'source');
    const skillDir = join(sourceDir, 'skills', 'trae-copy-json-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---
name: trae-copy-json-skill
description: A Trae copy JSON test skill
---

# Trae Copy JSON Skill
`
    );

    const projectDir = join(testDir, 'project');
    const isolatedHome = join(testDir, 'home');
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(join(isolatedHome, '.trae'), { recursive: true });

    const result = runCli(['add', sourceDir, '-y', '--copy', '--json'], projectDir, {
      ...noDetectedAgentEnv,
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
    });

    expect(result.exitCode).toBe(0);
    const [entry] = JSON.parse(result.stdout);
    expect(entry.path).not.toContain('.trae');
    expect(existsSync(entry.path)).toBe(true);
  });

  it.each([{ directories: ['.claude'], names: '' }])(
    'summarizes agent detection for $directories',
    ({ directories, names }) => {
      const source = join(testDir, 'source');
      const home = join(testDir, 'home');
      const project = join(testDir, 'project');
      mkdirSync(source);
      mkdirSync(home);
      mkdirSync(project);
      for (const directory of directories) mkdirSync(join(home, directory));
      writeFileSync(
        join(source, 'SKILL.md'),
        '---\nname: sample\ndescription: Sample skill\n---\n'
      );

      const result = runCli(['add', source, '-y', '--copy'], project, {
        HOME: home,
        GROK_HOME: join(home, '.grok'),
        SARVAM_HOME: join(home, '.sarvam'),
        REASONIX_HOME: join(home, '.reasonix'),
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toMatch(/^\s*[◇o]\s+\d+ agents\s*$/m);
      if (names) {
        expect(result.stdout).toContain(`Detected 2 agents: ${names}`);
      } else {
        expect(result.stdout).not.toContain('supported agents');
        expect(result.stdout).not.toContain('Loading agents');
        expect(result.stdout).not.toMatch(/^\s*[◇o][ \t]*\r?$/m);
      }
      expect(existsSync(join(project, '.agents', 'skills', 'sample', 'SKILL.md'))).toBe(true);
    }
  );

  it('should exit non-zero when the agent prompt cannot run without a TTY', () => {
    // Create a test skill
    const skillDir = join(testDir, 'skills', 'my-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---
name: my-skill
description: My test skill
---

# My Skill

Instructions here.
`
    );

    const targetDir = join(testDir, 'project');
    mkdirSync(targetDir, { recursive: true });

    // No agents are detected in the isolated test home, and stdin is a pipe
    // that hits EOF immediately, so the agent picker cannot collect input.
    // The CLI previously exited 0 here with nothing installed.
    const result = runCli(['add', testDir], targetDir);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toContain('Installation cancelled');
    expect(result.stderr).toContain('not a TTY');
    expect(existsSync(join(targetDir, '.claude', 'skills', 'my-skill'))).toBe(false);
    expect(existsSync(join(targetDir, '.agents', 'skills', 'my-skill'))).toBe(false);
  });

  it('preserves distinct copied install paths when --copy targets different agent directories', () => {
    const sourceDir = join(testDir, 'source');
    const skillDir = join(sourceDir, 'skills', 'multi-target-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---
name: multi-target-skill
description: Mixed copied destination regression test
---

# Multi Target Skill
`
    );

    const projectDir = join(testDir, 'project');
    mkdirSync(projectDir, { recursive: true });

    const result = runCli(
      ['add', sourceDir, '-y', '--copy', '--agent', 'codex', 'cursor', 'claude-code'],
      projectDir
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('✓ multi-target-skill (copied)');
    expect(countPathLinesForSkill(result.stdout, 'multi-target-skill')).toBe(2);
  });

  it('should describe Eve project installs as for the eve agent to use', () => {
    const sourceDir = join(testDir, 'source');
    const skillDir = join(sourceDir, 'eve-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---
name: eve-skill
description: Skill for eve wording
---

# Eve Skill

Instructions here.
`
    );

    const projectDir = join(testDir, 'project');
    mkdirSync(join(projectDir, 'agent'), { recursive: true });
    writeFileSync(
      join(projectDir, 'package.json'),
      JSON.stringify({ dependencies: { eve: '^0.11.5' } })
    );

    const result = runCli(['add', sourceDir, '-y', '--skill', 'eve-skill'], projectDir);

    expect(result.stdout).toContain('Installing to: eve agent');
    expect(result.stdout).not.toContain('Installing to: Eve');
    expect(result.stdout).toContain('Done!');
    expect(result.exitCode).toBe(0);
    expect(existsSync(join(projectDir, 'agent', 'skills', 'eve-skill', 'SKILL.md'))).toBe(true);
  });

  describe('global agent selection', () => {
    let source: string;
    let project: string;
    let agentHome: string;

    beforeEach(() => {
      source = join(testDir, 'source');
      project = join(testDir, 'project');
      agentHome = join(testDir, 'home');
      mkdirSync(source);
      mkdirSync(project);
      mkdirSync(agentHome);
      writeFileSync(join(source, 'SKILL.md'), '---\nname: scope-skill\ndescription: Scope\n---\n');
    });

    it.each([
      { label: 'detected agents', args: [] },
      { label: '--all', args: ['--all'] },
    ])('keeps an explicitly flagged Eve subagent with $label', ({ args }) => {
      mkdirSync(join(agentHome, '.codex'));
      const result = runCli(
        ['add', source, '-g', '-y', '--subagent', 'root', '--json', ...args],
        project,
        { HOME: agentHome }
      );

      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout)).toEqual([
        {
          name: 'scope-skill',
          status: 'failed',
          error: 'Eve does not support global skill installation',
        },
      ]);
      expect(existsSync(join(agentHome, '.agents', 'skills', 'scope-skill', 'SKILL.md'))).toBe(
        true
      );
    });
  });

  describe('subagent config.agents enforcement', () => {
    let sourceDir: string;
    let projectDir: string;

    beforeEach(() => {
      sourceDir = join(testDir, 'source');
      projectDir = join(testDir, 'project');
      mkdirSync(join(sourceDir, 'my-skill'), { recursive: true });
      writeFileSync(
        join(sourceDir, 'my-skill', 'SKILL.md'),
        '---\nname: my-skill\ndescription: demo\n---\n'
      );
      mkdirSync(projectDir, { recursive: true });
    });

    it('fails --subagent when config.agents excludes Eve and writes nothing', () => {
      writeFileSync(join(projectDir, 'skills.config.yaml'), 'agents:\n  exclude: [eve]\n');

      const result = runCli(
        ['add', sourceDir, '-a', 'universal', '--subagent', 'research', '-y', '--json'],
        projectDir
      );

      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout)).toEqual([
        { status: 'failed', error: 'Not allowed by config.agents: eve' },
      ]);
      expect(result.stderr).toContain('Not allowed by config.agents: eve');
      expect(existsSync(join(projectDir, 'agent', 'subagents'))).toBe(false);
      expect(existsSync(join(projectDir, 'skills-lock.json'))).toBe(false);
    });

    it('fails --subagent when config.agents.include does not contain Eve', () => {
      writeFileSync(join(projectDir, 'skills.config.yaml'), 'agents:\n  include: [claude-code]\n');

      const result = runCli(
        ['add', sourceDir, '--agent', 'claude-code', '--subagent', 'research', '-y', '--json'],
        projectDir
      );

      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout)).toEqual([
        { status: 'failed', error: 'Not allowed by config.agents: eve' },
      ]);
      expect(existsSync(join(projectDir, 'agent', 'subagents'))).toBe(false);
      expect(existsSync(join(projectDir, 'skills-lock.json'))).toBe(false);
    });

    it('keeps implying Eve for --subagent when config.agents allows it', () => {
      writeFileSync(join(projectDir, 'skills.config.yaml'), 'agents:\n  exclude: [codex]\n');

      const result = runCli(
        ['add', sourceDir, '-a', 'universal', '--subagent', 'research', '--copy', '-y'],
        projectDir
      );

      expect(result.exitCode).toBe(0);
      expect(
        existsSync(
          join(projectDir, 'agent', 'subagents', 'research', 'skills', 'my-skill', 'SKILL.md')
        )
      ).toBe(true);
      const lock = JSON.parse(readFileSync(join(projectDir, 'skills-lock.json'), 'utf8'));
      expect(lock.skills['my-skill'].subagents).toEqual(['research']);
    });

    it('keeps rejecting an explicit --agent eve when config.agents excludes Eve', () => {
      writeFileSync(join(projectDir, 'skills.config.yaml'), 'agents:\n  exclude: [eve]\n');

      const result = runCli(['add', sourceDir, '--agent', 'eve', '-y', '--json'], projectDir);

      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout)).toEqual([
        { status: 'failed', error: 'Not allowed by config.agents: eve' },
      ]);
      expect(existsSync(join(projectDir, 'agent', 'skills'))).toBe(false);
      expect(existsSync(join(projectDir, 'skills-lock.json'))).toBe(false);
    });

    it('never adds a blocked implied subagent agent in finalizeTargetAgents', async () => {
      const result = await finalizeTargetAgents(
        { agents: ['universal'], explicit: true, scope: false },
        {
          yes: true,
          subagent: ['research'],
          explicitlySelected: new Set(['universal']),
          agentsConfig: { exclude: ['eve'] },
        }
      );

      expect(result.targetAgents).toEqual(['universal']);
      expect(result.installTargets).toEqual([{ agent: 'universal' }]);
    });
  });

  it('reports an unmatched skill glob without writing an installation or lock', () => {
    const sourceDir = join(testDir, 'source');
    const projectDir = join(testDir, 'project');
    mkdirSync(join(sourceDir, 'skills', 'core-one'), { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(sourceDir, 'skills', 'core-one', 'SKILL.md'),
      '---\nname: core-one\ndescription: Test skill\n---\n'
    );

    const result = runCli(
      ['add', sourceDir, '--skill', 'missing-*', '--agent', 'universal', '-y'],
      projectDir
    );

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('No matching skills');
    expect(existsSync(join(projectDir, '.agents', 'skills'))).toBe(false);
    expect(existsSync(join(projectDir, 'skills-lock.json'))).toBe(false);
  });

  it('includes internal skills matched by a glob when explicitly enabled', () => {
    const sourceDir = join(testDir, 'source');
    const projectDir = join(testDir, 'project');
    mkdirSync(join(sourceDir, 'skills', 'core-internal'), { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(sourceDir, 'skills', 'core-internal', 'SKILL.md'),
      '---\nname: core-internal\ndescription: Test\nmetadata:\n  internal: true\n---\n'
    );

    const result = runCli(
      ['add', sourceDir, '--skill', 'core-*', '--agent', 'universal', '-y'],
      projectDir,
      { INSTALL_INTERNAL_SKILLS: '1' }
    );

    expect(result.exitCode).toBe(0);
    expect(existsSync(join(projectDir, '.agents', 'skills', 'core-internal', 'SKILL.md'))).toBe(
      true
    );
  });

  it('finds a selected skill nested under two category levels when shallower skills exist', () => {
    const sourceDir = join(testDir, 'source');
    const shallowSkillDir = join(sourceDir, 'skills', 'core-skills', 'amazon-bedrock');
    mkdirSync(shallowSkillDir, { recursive: true });
    writeFileSync(
      join(shallowSkillDir, 'SKILL.md'),
      `---
name: amazon-bedrock
description: Amazon Bedrock skill
---
# Amazon Bedrock
`
    );

    const skillDir = join(
      sourceDir,
      'skills',
      'specialized-skills',
      'database-skills',
      'amazon-dynamodb'
    );
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---
name: amazon-dynamodb
description: Amazon DynamoDB skill
---
# Amazon DynamoDB
`
    );

    const projectDir = join(testDir, 'project');
    mkdirSync(projectDir, { recursive: true });

    const result = runCli(
      ['add', sourceDir, '--skill', 'amazon-dynamodb', '--agent', 'codex', '--copy', '-y'],
      projectDir
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Selected 1 skill: amazon-dynamodb');
    expect(existsSync(join(projectDir, '.agents', 'skills', 'amazon-dynamodb', 'SKILL.md'))).toBe(
      true
    );
  });

  it('should report an invalid agent name in --json mode before reading the source', () => {
    const missingSource = join(testDir, 'does-not-exist');

    const result = runCli(
      ['add', missingSource, '-y', '--json', '--agent', 'claude_code'],
      testDir
    );
    expect(JSON.parse(result.stdout)).toEqual([
      { status: 'failed', error: 'Invalid agents: claude_code' },
    ]);
    expect(result.exitCode).toBe(1);
  });

  // #2111: a near miss gets a suggestion, a vague or unrelated name does not.
  it.each([['cursr', 'cursor']])(
    'should suggest the closest agent for --agent %s',
    (name, closest) => {
      const result = runCli(['add', join(testDir, 'does-not-exist'), '--agent', name], testDir);
      expect(result.stdout).toContain(`Invalid agents: ${name}`);
      expect(result.stdout).toContain(`Did you mean ${closest}?`);
      expect(result.exitCode).toBe(1);
    }
  );

  it('should restore from lock file with experimental_install', () => {
    const result = runCli(['experimental_install'], testDir);
    expect(result.stdout).toContain('No project skills found in skills-lock.json');
  });

  describe('--json output', () => {
    const writeSkill = (dir: string, name: string): void => {
      const skillDir = join(dir, 'skills', name);
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        `---\nname: ${name}\ndescription: A ${name} test skill\n---\n# ${name}\n`
      );
    };

    it('should output an installed entry as a JSON array', () => {
      const sourceDir = join(testDir, 'source');
      const projectDir = join(testDir, 'project');
      writeSkill(sourceDir, 'json-add-skill');
      mkdirSync(projectDir, { recursive: true });

      const result = runCli(
        ['add', sourceDir, '-y', '--agent', 'claude-code', '--json'],
        projectDir,
        noDetectedAgentEnv
      );

      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.stdout.trim());
      expect(Array.isArray(parsed)).toBe(true);
      expect(parsed.length).toBe(1);
      expect(parsed[0].name).toBe('json-add-skill');
      expect(parsed[0].status).toBe('installed');
      expect(parsed[0].source).toContain('source');
      expect(parsed[0].ref).toBeNull();
      expect(typeof parsed[0].hash).toBe('string');
      expect(parsed[0].hash.length).toBeGreaterThan(0);
      expect(typeof parsed[0].path).toBe('string');
      expect(parsed[0].path.length).toBeGreaterThan(0);
      expect(parsed[0].scope).toBe('project');
      expect(parsed[0].agents).toEqual(['Claude Code']);
      expect(parsed[0].mode).toBe('copy');
      // No ANSI codes, no banner, no clack boxes on stdout
      expect(result.stdout).not.toMatch(/\x1b\[/);
      expect(result.stdout).not.toContain('Installation Summary');
      expect(stripAnsi(result.stderr)).toContain('Installation Summary');
    });

    it('should report requested skills that match nothing as skipped', () => {
      const sourceDir = join(testDir, 'source');
      const projectDir = join(testDir, 'project');
      writeSkill(sourceDir, 'skill-one');
      mkdirSync(projectDir, { recursive: true });

      const result = runCli(
        [
          'add',
          sourceDir,
          '-y',
          '--agent',
          'claude-code',
          '--skill',
          'skill-one',
          'no-such-skill',
          '--json',
        ],
        projectDir,
        noDetectedAgentEnv
      );

      expect(result.exitCode).toBe(1);
      const parsed = JSON.parse(result.stdout.trim());
      expect(parsed.length).toBe(2);
      const skipped = parsed.find((e: any) => e.name === 'no-such-skill');
      expect(skipped.status).toBe('skipped');
      expect(skipped.reason).toContain('No matching skill');
      const installed = parsed.find((e: any) => e.name === 'skill-one');
      expect(installed.status).toBe('installed');
    });

    it('should reject --json combined with --list', () => {
      const sourceDir = join(testDir, 'source');
      writeSkill(sourceDir, 'skill-one');

      const result = runCli(
        ['add', sourceDir, '--list', '--json', '-y'],
        testDir,
        noDetectedAgentEnv
      );

      expect(result.exitCode).toBe(1);
      const parsed = JSON.parse(result.stdout.trim());
      expect(parsed).toEqual([
        {
          status: 'failed',
          error: 'The --json flag cannot be combined with --list.',
        },
      ]);
      expect(result.stderr).toContain('cannot be combined with --list');
    });

    it('should install from a generic Git URL in JSON mode', () => {
      const sourceDir = join(testDir, 'source.git');
      const projectDir = join(testDir, 'project');
      writeSkill(sourceDir, 'git-json-skill');
      mkdirSync(projectDir, { recursive: true });
      execFileSync('git', ['init'], { cwd: sourceDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'skills-test@example.com'], {
        cwd: sourceDir,
      });
      execFileSync('git', ['config', 'user.name', 'Skills Test'], { cwd: sourceDir });
      execFileSync('git', ['add', '.'], { cwd: sourceDir });
      execFileSync('git', ['commit', '-m', 'add test skill'], {
        cwd: sourceDir,
        stdio: 'ignore',
      });

      const sourceUrl = `file://${sourceDir}`;
      const result = runCli(
        ['add', sourceUrl, '-y', '--agent', 'claude-code', '--json'],
        projectDir,
        noDetectedAgentEnv
      );

      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.stdout.trim());
      expect(parsed).toHaveLength(1);
      expect(parsed[0]).toMatchObject({
        name: 'git-json-skill',
        status: 'installed',
        source: sourceUrl,
      });
      expect(parsed[0].hash).toMatch(/^[a-f0-9]{64}$/);
    });
  });
});

describe('getLockSource', () => {
  it('preserves gitlab.com HTTPS URLs for lock files', () => {
    expect(getLockSource('https://gitlab.com/acme/skills.git', 'acme/skills')).toBe(
      'https://gitlab.com/acme/skills.git'
    );
  });
});

describe('getProjectLockSourceUrl', () => {
  it('records sourceUrl for GitLab sources installed into project locks', () => {
    expect(getProjectLockSourceUrl('gitlab', 'https://gitlab.com/acme/skills.git')).toBe(
      'https://gitlab.com/acme/skills.git'
    );
  });
});

describe('buildSummaryPathLines', () => {
  const cwd = resolve('/project');
  const format = (targets: InstallTarget[], mode: 'copy' | 'symlink') =>
    buildSummaryPathLines('my-skill', targets, mode, false, cwd).map((line) =>
      stripAnsi(line).replace(/\\/g, '/')
    );

  it('uses the canonical path in symlink mode and preserves Eve subagent dirs', () => {
    expect(format([{ agent: 'codex' }, { agent: 'openclaw' }], 'symlink')).toEqual([
      './.agents/skills/my-skill',
    ]);
    expect(format([{ agent: 'eve', subagent: 'research' }], 'copy')).toEqual([
      './agent/subagents/research/skills/my-skill',
    ]);
  });
});

describe('formatProjectExclusivePromptMessage', () => {
  it('describes selected skills as for the eve agent to use', () => {
    const message = formatProjectExclusivePromptMessage('eve', [
      { name: 'eve-skill', description: 'Skill for eve wording', path: '/tmp/eve-skill' },
    ]);

    expect(stripAnsi(message)).toBe(
      'Detected an eve project. Install eve-skill for your eve agent to use?'
    );
  });
});

describe('isInternalSkill', () => {
  it.each([
    [true, true],
    ['true', true],
    ['1', true],
    [false, false],
    ['false', false],
    ['0', false],
    ['', false],
    ['True', false],
    ['TRUE', false],
    [' true ', false],
    [1, false],
    [0, false],
    [null, false],
    [undefined, false],
    [[], false],
    [{}, false],
  ])('treats metadata.internal=%s as internal=%s', (value, expected) => {
    expect(isInternalSkill({ internal: value })).toBe(expected);
  });
});

describe('parseAddOptions', () => {
  it.each([
    { exclude: 'skip-[(],beta,skip-me\\,comma', names: ['skip-(', 'skip-me,comma'] },
    { exclude: 'draft(,beta', names: ['draft('] },
    { exclude: 'draft-@(one,two|three),beta', names: ['draft-one,two', 'draft-three'] },
    { exclude: 'draft[,skip-{one,two},beta', names: ['draft[', 'skip-one', 'skip-two'] },
    {
      exclude: 'draft{,skip-@(one,two|three),beta',
      names: ['draft{', 'skip-one,two', 'skip-three'],
    },
    { exclude: 'draft-@(one,beta', names: ['draft-@(one'] },
    { exclude: 'PART[--][[:DIGIT:],],other-[]a,b],beta', names: ['part-1', 'other-b'] },
    { exclude: 'part[[:lower:]],beta', names: ['partA'], keep: ['part1'] },
  ])('matches the comma-separated exclusions in $exclude', ({ exclude, names, keep = [] }) => {
    const { options, errors } = parseAddOptions(['source', '--exclude', exclude]);
    expect(errors).toEqual([]);
    const excluded = matchSkillExclusions(
      [...names, 'beta', ...keep, 'keep'],
      options.exclude,
      (name) => [name]
    );
    expect(excluded).toEqual(new Set([...names, 'beta']));
  });

  it('keeps glob groups and escaped commas intact when parsing exclusions', () => {
    const result = parseAddOptions([
      'source',
      '--exclude',
      'skip-{one,{two,three}}, literal-[a,b], escaped\\,comma',
      '--exclude',
      'other',
    ]);
    expect(result.options.exclude).toEqual([
      'skip-{one,{two,three}}',
      'literal-[a,b]',
      'escaped\\,comma',
      'other',
    ]);
  });

  it('should reject invalid JSON metadata', () => {
    const result = parseAddOptions(['source', '--metadata', '{not-json}']);

    expect(result.options.metadata).toBeUndefined();
    expect(result.errors.map((e) => e.message)).toEqual(['--metadata must be valid JSON']);
  });
});

describe('find-skills prompt with -y flag', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `skills-yes-flag-test-${Date.now()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should not install find-skills when running inside an agent', () => {
    const skillDir = join(testDir, 'test-skill');
    const homeDir = join(testDir, 'home');
    mkdirSync(skillDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: agent-mode-test-skill\ndescription: A test skill for agent mode testing\n---\n'
    );

    const result = runCli(['add', testDir, '--skill', 'agent-mode-test-skill'], testDir, {
      AI_AGENT: 'claude',
      HOME: homeDir,
    });

    expect(result.stdout).toContain('Agent detected — installing non-interactively');
    expect(result.stdout).not.toContain('Install the find-skills skill');
    expect(result.stdout).not.toContain('Installing find-skills skill');
    expect(existsSync(join(homeDir, '.claude', 'skills', 'find-skills'))).toBe(false);
    expect(existsSync(join(homeDir, '.agents', 'skills', 'find-skills'))).toBe(false);
    expect(result.exitCode).toBe(0);
  });
});

describe('add command --gitignore', () => {
  let testDir: string;
  let sourceDir: string;
  let projectDir: string;

  beforeEach(() => {
    testDir = join(
      tmpdir(),
      `skills-add-gitignore-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    sourceDir = join(testDir, 'source');
    projectDir = join(testDir, 'project');
    mkdirSync(join(sourceDir, 'skills', 'alpha'), { recursive: true });
    mkdirSync(join(sourceDir, 'skills', 'beta'), { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(sourceDir, 'skills', 'alpha', 'SKILL.md'),
      '---\nname: alpha\ndescription: Alpha skill\n---\n'
    );
    writeFileSync(
      join(sourceDir, 'skills', 'beta', 'SKILL.md'),
      '---\nname: beta\ndescription: Beta skill\n---\n'
    );
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('adds project-scoped installed skill paths to .gitignore and git ignores them', () => {
    execFileSync('git', ['init', '-q'], { cwd: projectDir });

    const result = runCli(
      ['add', sourceDir, '--skill', 'alpha', '-a', 'claude-code', 'universal', '-y', '--gitignore'],
      projectDir
    );

    expect(result.exitCode).toBe(0);
    expect(readFileSync(join(projectDir, '.gitignore'), 'utf-8')).toBe(
      '# skills:start\n/.agents/skills/alpha\n/.claude/skills/alpha\n# skills:end\n'
    );
    const untracked = execFileSync('git', ['status', '--porcelain', '-uall'], {
      cwd: projectDir,
      encoding: 'utf-8',
    });
    expect(untracked).not.toContain('.agents/skills/alpha');
    expect(untracked).not.toContain('.claude/skills/alpha');
  });

  it('skips folders already ignored in .gitignore', () => {
    writeFileSync(join(projectDir, '.gitignore'), '.claude/skills/\n');

    const result = runCli(
      ['add', sourceDir, '--skill', 'alpha', '-a', 'claude-code', 'universal', '-y', '--gitignore'],
      projectDir
    );

    expect(result.exitCode).toBe(0);
    expect(readFileSync(join(projectDir, '.gitignore'), 'utf-8')).toBe(
      '.claude/skills/\n\n# skills:start\n/.agents/skills/alpha\n# skills:end\n'
    );
  });

  it('respects gitignore setting from skills.config.yaml and allows CLI overrides', () => {
    writeFileSync(join(projectDir, 'skills.config.yaml'), 'gitignore: always\n');

    // --no-gitignore overrides config `gitignore: always`
    const skipped = runCli(
      ['add', sourceDir, '--skill', 'alpha', '-a', 'universal', '-y', '--no-gitignore'],
      projectDir
    );
    expect(skipped.exitCode).toBe(0);
    expect(existsSync(join(projectDir, '.gitignore'))).toBe(false);

    // --no-config ignores skills.config.yaml
    const noConfig = runCli(
      ['add', sourceDir, '--skill', 'alpha', '-a', 'universal', '-y', '--no-config'],
      projectDir
    );
    expect(noConfig.exitCode).toBe(0);
    expect(existsSync(join(projectDir, '.gitignore'))).toBe(false);

    // Config `gitignore: always` updates .gitignore automatically
    const fromConfig = runCli(
      ['add', sourceDir, '--skill', 'alpha', '-a', 'universal', '-y'],
      projectDir
    );
    expect(fromConfig.exitCode).toBe(0);
    expect(readFileSync(join(projectDir, '.gitignore'), 'utf-8')).toBe(
      '# skills:start\n/.agents/skills/alpha\n# skills:end\n'
    );

    // Config `gitignore: false` is overridden by explicit --gitignore
    writeFileSync(join(projectDir, 'skills.config.yaml'), 'gitignore: false\n');
    const override = runCli(
      ['add', sourceDir, '--skill', 'beta', '-a', 'universal', '-y', '--gitignore'],
      projectDir
    );
    expect(override.exitCode).toBe(0);
    expect(readFileSync(join(projectDir, '.gitignore'), 'utf-8')).toBe(
      '# skills:start\n/.agents/skills/alpha\n/.agents/skills/beta\n# skills:end\n'
    );

    // Last flag wins when both --gitignore and --no-gitignore are passed
    expect(parseAddOptions(['owner/repo', '--gitignore', '--no-gitignore']).options.gitignore).toBe(
      false
    );
    expect(parseAddOptions(['owner/repo', '--no-gitignore', '--gitignore']).options.gitignore).toBe(
      true
    );
  });

  it('respects exclude from global/local YAML config, unions with --exclude, and skips on --no-config', () => {
    const multiSource = join(testDir, 'multi-source');
    for (const name of ['alpha', 'beta', 'gamma', 'legacy-one']) {
      mkdirSync(join(multiSource, 'skills', name), { recursive: true });
      writeFileSync(
        join(multiSource, 'skills', name, 'SKILL.md'),
        `---\nname: ${name}\ndescription: Skill ${name}\n---\n\n# ${name}\n`
      );
    }

    const fakeHome = join(testDir, 'fake-home');
    const globalConfigDir = join(fakeHome, '.config', 'skills');
    mkdirSync(globalConfigDir, { recursive: true });
    const env = {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      XDG_CONFIG_HOME: join(fakeHome, '.config'),
    };

    // 1. Global config exclude applies when no local exclude is set
    writeFileSync(join(globalConfigDir, 'config.yaml'), 'exclude:\n  - alpha\n');
    const globalRun = runCli(
      ['add', multiSource, '--skill', '*', '-a', 'universal', '-y'],
      projectDir,
      env
    );
    expect(globalRun.exitCode).toBe(0);
    expect(existsSync(join(projectDir, '.agents/skills/alpha'))).toBe(false);
    expect(existsSync(join(projectDir, '.agents/skills/beta/SKILL.md'))).toBe(true);
    expect(existsSync(join(projectDir, '.agents/skills/gamma/SKILL.md'))).toBe(true);
    expect(existsSync(join(projectDir, '.agents/skills/legacy-one/SKILL.md'))).toBe(true);

    // 2. Local config overrides global exclude per key, and CLI --exclude unions with local exclude
    rmSync(join(projectDir, '.agents'), { recursive: true, force: true });
    rmSync(join(projectDir, 'skills-lock.json'), { force: true });
    writeFileSync(join(projectDir, 'skills.config.yaml'), 'exclude:\n  - legacy-*\n');
    const unionRun = runCli(
      ['add', multiSource, '--skill', '*', '--exclude', 'gamma', '-a', 'universal', '-y'],
      projectDir,
      env
    );
    expect(unionRun.exitCode).toBe(0);
    expect(existsSync(join(projectDir, '.agents/skills/alpha/SKILL.md'))).toBe(true);
    expect(existsSync(join(projectDir, '.agents/skills/beta/SKILL.md'))).toBe(true);
    expect(existsSync(join(projectDir, '.agents/skills/gamma'))).toBe(false);
    expect(existsSync(join(projectDir, '.agents/skills/legacy-one'))).toBe(false);

    // 3. --no-config skips config exclusions while still honoring CLI --exclude
    rmSync(join(projectDir, '.agents'), { recursive: true, force: true });
    rmSync(join(projectDir, 'skills-lock.json'), { force: true });
    const noConfigRun = runCli(
      [
        'add',
        multiSource,
        '--skill',
        '*',
        '--exclude',
        'gamma',
        '--no-config',
        '-a',
        'universal',
        '-y',
      ],
      projectDir,
      env
    );
    expect(noConfigRun.exitCode).toBe(0);
    expect(existsSync(join(projectDir, '.agents/skills/alpha/SKILL.md'))).toBe(true);
    expect(existsSync(join(projectDir, '.agents/skills/beta/SKILL.md'))).toBe(true);
    expect(existsSync(join(projectDir, '.agents/skills/gamma'))).toBe(false);
    expect(existsSync(join(projectDir, '.agents/skills/legacy-one/SKILL.md'))).toBe(true);
  });

  it('handles read-only locks, global overwrite warnings, and invalid skills-lock.json files', () => {
    // 1. Read-only project lock exits 1 and reports lock write failure
    const lockFailProject = join(testDir, 'lock-fail');
    const lockFailSkill = join(lockFailProject, 'src', 'alpha');
    mkdirSync(lockFailSkill, { recursive: true });
    writeFileSync(join(lockFailSkill, 'SKILL.md'), '---\nname: alpha\ndescription: alpha\n---\n');
    const roLock = join(lockFailProject, 'skills-lock.json');
    writeFileSync(roLock, JSON.stringify({ version: 1, skills: {} }));
    chmodSync(roLock, 0o444);
    try {
      const res = runCli(['add', lockFailSkill, '-a', 'universal', '-y'], lockFailProject);
      expect(res.exitCode).toBe(1);
      expect(res.stdout).toContain('could not record it in');
      expect(existsSync(join(lockFailProject, '.agents', 'skills', 'alpha', 'SKILL.md'))).toBe(
        true
      );
    } finally {
      chmodSync(roLock, 0o644);
    }

    // 2. Global install overwrite warning for an agent with its own global dir
    const overwriteHome = join(testDir, 'overwrite-home');
    const overwriteProject = join(testDir, 'overwrite-project');
    mkdirSync(overwriteHome, { recursive: true });
    mkdirSync(overwriteProject, { recursive: true });
    runCli(['add', lockFailSkill, '-y', '-g', '--agent', 'claude-code'], overwriteProject, {
      HOME: overwriteHome,
    });
    const secondAdd = runCli(
      ['add', lockFailSkill, '-y', '-g', '--agent', 'claude-code'],
      overwriteProject,
      { HOME: overwriteHome }
    );
    expect(secondAdd.stdout).toMatch(/overwrites:\s+Claude Code/);

    // 3. Invalid skills-lock.json: list warns & keeps lock untouched; add treats invalid source lock as empty
    const conflictedLock =
      '<<<<<<< HEAD\n{ "version": 2, "skills": {} }\n=======\n{ "version": 2, "skills": {} }\n>>>>>>> feature-branch\n';
    const invProject = join(testDir, 'invalid-lock-project');
    const invSource = join(testDir, 'invalid-lock-source');
    mkdirSync(join(invProject, '.agents', 'skills', 'alpha'), { recursive: true });
    writeFileSync(
      join(invProject, '.agents', 'skills', 'alpha', 'SKILL.md'),
      '---\nname: alpha\ndescription: alpha\n---\n'
    );
    mkdirSync(join(invSource, 'skills', 'beta'), { recursive: true });
    writeFileSync(
      join(invSource, 'skills', 'beta', 'SKILL.md'),
      '---\nname: beta\ndescription: beta\n---\n'
    );
    const invLockPath = join(invProject, 'skills-lock.json');
    writeFileSync(invLockPath, conflictedLock);

    const listRes = runCli(['list'], invProject);
    expect(listRes.exitCode).toBe(0);
    expect(listRes.stderr).toContain(`Warning: [SKILLS_INVALID_LOCAL_LOCK] Invalid ${invLockPath}`);
    expect(listRes.stdout).toContain('alpha');
    expect(readFileSync(invLockPath, 'utf-8')).toBe(conflictedLock);

    writeFileSync(join(invSource, 'skills-lock.json'), conflictedLock);
    rmSync(invLockPath);
    const addRes = runCli(['add', invSource, '--skill', 'beta', '-y'], invProject);
    expect(addRes.exitCode).toBe(0);
    expect(existsSync(join(invProject, '.agents', 'skills', 'beta', 'SKILL.md'))).toBe(true);
  });
});

describe('runAdd missing-ref hints', () => {
  const missingRefDetail = 'fatal: Remote branch readme not found in upstream origin';

  async function setupRunAdd(detail: string) {
    vi.resetModules();
    const logMessage = vi.fn();
    const noop = () => {};

    vi.doMock('@clack/prompts', () => ({
      intro: noop,
      outro: noop,
      note: noop,
      confirm: vi.fn().mockResolvedValue(true),
      cancel: noop,
      log: {
        info: noop,
        message: logMessage,
        warn: noop,
        error: noop,
        step: noop,
        success: noop,
      },
      spinner: () => ({ start: noop, stop: noop, message: noop }),
    }));

    vi.doMock('../../agents/detect.ts', () => ({
      detectAgent: vi.fn().mockResolvedValue({ isAgent: false, agent: { name: 'none' } }),
      getAgentType: vi.fn(),
    }));

    vi.doMock('../../sources/blob.ts', async (importActual) => ({
      ...(await importActual<typeof import('../../sources/blob.ts')>()),
      fetchRepoInfo: vi.fn().mockResolvedValue(null),
    }));

    const { diagnostics } = await import('../../diagnostics.ts');
    const cloneError = diagnostics.SKILLS_GIT_CLONE_FAILED({
      url: 'https://github.com/acme/skills.git',
      detail,
    });

    vi.doMock('../../sources/git.ts', async (importActual) => ({
      ...(await importActual<typeof import('../../sources/git.ts')>()),
      cloneRepo: vi.fn().mockRejectedValue(cloneError),
      cleanupTempDir: vi.fn().mockResolvedValue(undefined),
    }));

    vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit called');
    });

    const { runAdd } = await import('./add.ts');
    return { runAdd, logMessage };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('@clack/prompts');
    vi.doUnmock('../../agents/detect.ts');
    vi.doUnmock('../../sources/blob.ts');
    vi.doUnmock('../../sources/git.ts');
    vi.resetModules();
  });

  it('explains missing fragment refs for GitHub root URLs in text and JSON output', async () => {
    const { runAdd, logMessage } = await setupRunAdd(missingRefDetail);

    await expect(
      runAdd(['https://github.com/acme/skills?tab=readme-ov-file#agent-skills'], {
        list: true,
        fullDepth: true,
      })
    ).rejects.toThrow('process.exit called');
    expect(logMessage.mock.calls.flat().join(' ')).toContain(
      'URL fragment was treated as a Git ref'
    );

    const jsonOutput = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(
      runAdd(['https://github.com/acme/skills#readme'], {
        json: true,
        yes: true,
        fullDepth: true,
      })
    ).rejects.toThrow('process.exit called');
    const result = JSON.parse(String(jsonOutput.mock.calls.at(-1)?.[0]));
    expect(result[0].error).toContain('Remote branch readme not found');
    expect(result[0].error).toContain('URL fragment was treated as a Git ref');
  });

  it('omits the fragment hint for .git URLs, non-root paths, and other clone errors', async () => {
    const cases: Array<[string, string]> = [
      ['https://github.com/acme/skills.git#readme', missingRefDetail],
      ['https://github.com/acme/skills/tree/main/skills#readme', missingRefDetail],
      ['https://github.com/acme/skills#readme', 'fatal: unable to access: network error'],
    ];

    for (const [source, detail] of cases) {
      const { runAdd, logMessage } = await setupRunAdd(detail);
      await expect(runAdd([source], { list: true, fullDepth: true })).rejects.toThrow(
        'process.exit called'
      );
      expect(logMessage.mock.calls.flat().join(' '), source).not.toContain(
        'URL fragment was treated as a Git ref'
      );
    }
  });

  it('explains how to write a branch with slashes in tree URLs in text and JSON output', async () => {
    const source = 'https://github.com/acme/skills/tree/feature/foo/skills/x';
    const { runAdd, logMessage } = await setupRunAdd(missingRefDetail);

    await expect(runAdd([source], { list: true, fullDepth: true })).rejects.toThrow(
      'process.exit called'
    );
    expect(logMessage.mock.calls.flat().join(' ')).toContain('/tree/feature%2Flogin');

    const jsonOutput = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(runAdd([source], { json: true, yes: true, fullDepth: true })).rejects.toThrow(
      'process.exit called'
    );
    const result = JSON.parse(String(jsonOutput.mock.calls.at(-1)?.[0]));
    expect(result[0].error).toContain('Remote branch readme not found');
    expect(result[0].error).toContain('/tree/feature%2Flogin');
  });

  it('omits the tree URL hint for encoded refs, refs without a path, and other clone errors', async () => {
    const cases: Array<[string, string]> = [
      ['https://github.com/acme/skills/tree/feature%2Ffoo/skills', missingRefDetail],
      ['https://github.com/acme/skills/tree/feature', missingRefDetail],
      ['https://github.com/acme/skills/tree/feature/foo', 'fatal: Authentication failed'],
      ['https://github.com/acme/skills/tree/feature/foo', 'remote: Repository not found.'],
      ['https://github.com/acme/skills/tree/feature/foo', 'fatal: unable to access: network error'],
    ];

    for (const [source, detail] of cases) {
      const { runAdd, logMessage } = await setupRunAdd(detail);
      await expect(runAdd([source], { list: true, fullDepth: true })).rejects.toThrow(
        'process.exit called'
      );
      expect(logMessage.mock.calls.flat().join(' '), `${source} ${detail}`).not.toContain(
        '%2Flogin'
      );
    }
  });
});

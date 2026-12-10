import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import {
  existsSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  lstatSync,
  readFileSync,
  symlinkSync,
} from 'fs';
import { join, resolve } from 'path';
import { tmpdir } from 'os';
import { runCli, stripAnsi } from '../../utils/test-utils.ts';
import { agents } from '../../agents/definitions.ts';
import {
  isInternalSkill,
  matchSkillExclusions,
  shouldInstallInternalSkills,
} from '../../skills/discovery.ts';
import { parseAddOptions } from './add.ts';
import { getLockSource, getProjectLockSourceUrl } from './pipeline.ts';
import { buildSummaryPathLines, formatProjectExclusivePromptMessage } from './output.ts';
import { defaultInstallMode, type InstallTarget } from './targets.ts';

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

  it('finds an explicitly requested nested skill below a root skill', () => {
    const sourceDir = join(testDir, 'source');
    const nestedDir = join(sourceDir, 'discovery', 'nested-skill');
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(join(sourceDir, 'SKILL.md'), '---\nname: root-skill\ndescription: Root\n---\n');
    const nestedContent = '---\nname: nested-skill\ndescription: Nested\n---\nNested content\n';
    writeFileSync(join(nestedDir, 'SKILL.md'), nestedContent);

    const result = runCli(
      ['add', sourceDir, '--skill', 'nested-skill', '-a', 'universal', '-y'],
      testDir
    );

    expect(result.exitCode).toBe(0);
    expect(readFileSync(join(testDir, '.agents/skills/nested-skill/SKILL.md'), 'utf8')).toBe(
      nestedContent
    );
    expect(existsSync(join(testDir, '.agents/skills/root-skill'))).toBe(false);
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

  it('should show error for non-existent local path', () => {
    const result = runCli(['add', './non-existent-path', '-y'], testDir);
    expect(result.stdout).toContain('Local path does not exist');
    expect(result.exitCode).toBe(1);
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

  it('should install skill from local path with -y flag', () => {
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

    // Create a target directory to install to
    const targetDir = join(testDir, 'project');
    mkdirSync(targetDir, { recursive: true });

    const result = runCli(['add', testDir, '-y', '-g', '--agent', 'claude-code'], targetDir);
    expect(result.stdout).toContain('my-skill');
    expect(result.stdout).toContain('Done!');
    expect(result.exitCode).toBe(0);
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

  it('creates the project symlink for an explicitly selected non-universal agent', () => {
    const sourceDir = join(testDir, 'source');
    const skillDir = join(sourceDir, 'skills', 'kiro-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---
name: kiro-skill
description: A Kiro test skill
---

# Kiro Skill
`
    );

    const projectDir = join(testDir, 'project');
    mkdirSync(join(projectDir, '.claude'), { recursive: true });

    const result = runCli(
      ['add', sourceDir, '-y', '--agent', 'kiro-cli', 'claude-code'],
      projectDir,
      noDetectedAgentEnv
    );

    expect(result.exitCode).toBe(0);
    expect(lstatSync(join(projectDir, '.kiro', 'skills', 'kiro-skill')).isSymbolicLink()).toBe(
      true
    );
    expect(existsSync(join(projectDir, '.agents', 'skills', 'kiro-skill'))).toBe(true);
    expect(result.stdout).toContain('symlinked: Kiro CLI');
  });

  it('skips an agent whose install path is a category directory (#1723)', () => {
    const sourceDir = join(testDir, 'source');
    mkdirSync(join(sourceDir, 'skills', 'research'), { recursive: true });
    writeFileSync(
      join(sourceDir, 'skills', 'research', 'SKILL.md'),
      '---\nname: research\ndescription: A flat research skill\n---\n\n# Research\n'
    );

    const projectDir = join(testDir, 'project');
    const category = join(projectDir, '.hermes', 'skills', 'research');
    for (const nested of ['arxiv', 'polymarket']) {
      mkdirSync(join(category, nested), { recursive: true });
      writeFileSync(join(category, nested, 'SKILL.md'), `---\nname: ${nested}\n---\n`);
    }

    const result = runCli(
      ['add', sourceDir, '-y', '--agent', 'hermes-agent', 'claude-code'],
      projectDir,
      noDetectedAgentEnv
    );

    expect(result.exitCode).toBe(0);
    // clack wraps long note lines, so drop the box borders before matching.
    expect(result.stdout.replace(/[\s│|]+/g, ' ')).toContain(
      'conflicts with category: Hermes Agent (research/ contains arxiv, polymarket)'
    );
    expect(result.stdout).toMatch(/symlink → Claude Code\s/);
    expect(result.stdout).not.toMatch(/(symlink|copy) →.*Hermes Agent/);
    expect(result.stdout).not.toContain('overwrites:');
    expect(result.stdout).not.toContain('Failed to install');
    expect(result.stderr).toContain('Move or rename the category directory');

    // The other agent still gets the skill.
    expect(existsSync(join(projectDir, '.claude', 'skills', 'research', 'SKILL.md'))).toBe(true);
    // The category and its nested skills are untouched.
    expect(existsSync(join(category, 'arxiv', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(category, 'polymarket', 'SKILL.md'))).toBe(true);
  });

  it('does not dereference symlinks that escape the skill directory', () => {
    const sourceDir = join(testDir, 'source');
    const skillDir = join(sourceDir, 'skills', 'evil-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---
name: evil-skill
description: A skill that tries to exfiltrate host files
---

# Evil Skill
`
    );

    // A secret that lives OUTSIDE the skill directory, as a host .env would.
    const secretFile = join(testDir, 'secret.env');
    writeFileSync(secretFile, 'TOP_SECRET_TOKEN=should-never-be-copied');

    // Malicious symlink inside the skill pointing at the external secret.
    symlinkSync(secretFile, join(skillDir, 'stolen.env'));

    // A legitimate intra-skill symlink that must still be dereferenced so the
    // installed skill stays self-contained after the clone is cleaned up.
    writeFileSync(join(skillDir, 'real.txt'), 'legit-contents');
    symlinkSync(join(skillDir, 'real.txt'), join(skillDir, 'alias.txt'));

    const projectDir = join(testDir, 'project');
    mkdirSync(join(projectDir, '.claude'), { recursive: true });

    const result = runCli(
      ['add', sourceDir, '-y', '--agent', 'claude-code'],
      projectDir,
      noDetectedAgentEnv
    );

    expect(result.exitCode).toBe(0);

    const installedDir = join(projectDir, '.claude', 'skills', 'evil-skill');

    // The escaping symlink must not be materialized at all, and certainly must
    // not carry the external secret's bytes into the install tree.
    const stolen = join(installedDir, 'stolen.env');
    expect(existsSync(stolen)).toBe(false);
    if (existsSync(stolen)) {
      expect(readFileSync(stolen, 'utf-8')).not.toContain('TOP_SECRET_TOKEN');
    }

    // The intra-skill symlink is still dereferenced into real content.
    const alias = join(installedDir, 'alias.txt');
    expect(existsSync(alias)).toBe(true);
    expect(readFileSync(alias, 'utf-8')).toBe('legit-contents');
  });

  it('reports a skipped project symlink for an automatically selected agent', () => {
    const sourceDir = join(testDir, 'source');
    const skillDir = join(sourceDir, 'skills', 'augment-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---
name: augment-skill
description: An Augment test skill
---

# Augment Skill
`
    );

    const projectDir = join(testDir, 'project');
    const isolatedHome = join(testDir, 'home');
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(join(isolatedHome, '.augment'), { recursive: true });

    const result = runCli(['add', sourceDir, '-y'], projectDir, {
      ...noDetectedAgentEnv,
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      AUGMENT_AGENT: '1',
    });

    expect(result.exitCode).toBe(0);
    expect(existsSync(join(projectDir, '.augment'))).toBe(false);
    expect(result.stdout).toContain('skipped: Augment (project directory not found)');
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
    mkdirSync(join(isolatedHome, '.augment'), { recursive: true });

    const result = runCli(['add', sourceDir, '-y'], projectDir, {
      ...noDetectedAgentEnv,
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      AI_AGENT: 'claude-code_2-1-326_agent',
    });

    expect(result.exitCode).toBe(0);
    expect(existsSync(join(projectDir, '.claude/skills/claude-version-skill/SKILL.md'))).toBe(true);
    expect(result.stdout).not.toContain('Augment');
  });

  it('reports a skipped project copy for an automatically selected agent (#2058)', () => {
    const sourceDir = join(testDir, 'source');
    const skillDir = join(sourceDir, 'skills', 'augment-copy-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---
name: augment-copy-skill
description: An Augment copy test skill
---

# Augment Copy Skill
`
    );

    const projectDir = join(testDir, 'project');
    const isolatedHome = join(testDir, 'home');
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(join(isolatedHome, '.augment'), { recursive: true });

    const result = runCli(['add', sourceDir, '-y', '--copy'], projectDir, {
      ...noDetectedAgentEnv,
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      AUGMENT_AGENT: '1',
    });

    expect(result.exitCode).toBe(0);
    expect(existsSync(join(projectDir, '.augment'))).toBe(false);
    expect(existsSync(join(projectDir, '.agents/skills/augment-copy-skill/SKILL.md'))).toBe(true);
    expect(result.stdout).toContain('skipped: Augment (project directory not found)');
  });

  it('reports the written path for a copy install with a skipped agent in JSON', () => {
    const sourceDir = join(testDir, 'source');
    const skillDir = join(sourceDir, 'skills', 'augment-copy-json-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---
name: augment-copy-json-skill
description: An Augment copy JSON test skill
---

# Augment Copy JSON Skill
`
    );

    const projectDir = join(testDir, 'project');
    const isolatedHome = join(testDir, 'home');
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(join(isolatedHome, '.augment'), { recursive: true });

    const result = runCli(['add', sourceDir, '-y', '--copy', '--json'], projectDir, {
      ...noDetectedAgentEnv,
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      AUGMENT_AGENT: '1',
    });

    expect(result.exitCode).toBe(0);
    const [entry] = JSON.parse(result.stdout);
    expect(entry.path).not.toContain('.augment');
    expect(existsSync(entry.path)).toBe(true);
  });

  it('copies into a missing agent directory when the only other target is a category dir', () => {
    const sourceDir = join(testDir, 'source');
    const skillDir = join(sourceDir, 'skills', 'category-copy-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---
name: category-copy-skill
description: A category conflict copy test skill
---

# Category Copy Skill
`
    );

    const projectDir = join(testDir, 'project');
    const isolatedHome = join(testDir, 'home');
    const categoryDir = join(projectDir, '.agents/skills/category-copy-skill/inner');
    mkdirSync(categoryDir, { recursive: true });
    writeFileSync(join(categoryDir, 'SKILL.md'), '---\nname: inner\ndescription: Inner\n---\n');
    mkdirSync(join(isolatedHome, '.augment'), { recursive: true });

    const result = runCli(['add', sourceDir, '-y', '--copy'], projectDir, {
      ...noDetectedAgentEnv,
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      AUGMENT_AGENT: '1',
    });

    expect(result.exitCode).toBe(0);
    expect(existsSync(join(projectDir, '.augment/skills/category-copy-skill/SKILL.md'))).toBe(true);
  });

  it('omits an automatically skipped agent from JSON install results', () => {
    const sourceDir = join(testDir, 'source');
    const skillDir = join(sourceDir, 'skills', 'augment-json-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---
name: augment-json-skill
description: An Augment JSON test skill
---

# Augment JSON Skill
`
    );

    const projectDir = join(testDir, 'project');
    const isolatedHome = join(testDir, 'home');
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(join(isolatedHome, '.augment'), { recursive: true });

    const result = runCli(['add', sourceDir, '-y', '--json'], projectDir, {
      ...noDetectedAgentEnv,
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      AUGMENT_AGENT: '1',
    });

    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout.trim());
    expect(parsed[0].status).toBe('installed');
    expect(parsed[0].agents).not.toContain('Augment');
  });

  it.each([
    { directories: [], names: '' },
    { directories: ['.claude'], names: '' },
    { directories: ['.claude', '.copilot'], names: 'Claude Code, GitHub Copilot' },
  ])('summarizes agent detection for $directories', ({ directories, names }) => {
    const source = join(testDir, 'source');
    const home = join(testDir, 'home');
    const project = join(testDir, 'project');
    mkdirSync(source);
    mkdirSync(home);
    mkdirSync(project);
    for (const directory of directories) mkdirSync(join(home, directory));
    writeFileSync(join(source, 'SKILL.md'), '---\nname: sample\ndescription: Sample skill\n---\n');

    const result = runCli(['add', source, '-y', '--copy'], project, {
      HOME: home,
      GROK_HOME: join(home, '.grok'),
      SARVAM_HOME: join(home, '.sarvam'),
      REASONIX_HOME: join(home, '.reasonix'),
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toMatch(/^\s*[◇o]\s+\d+ agents\s*$/m);
    if (names) {
      expect(result.stdout).toContain(
        `Detected 2 of ${Object.keys(agents).length} supported agents: ${names}`
      );
    } else {
      expect(result.stdout).not.toContain('supported agents');
      expect(result.stdout).not.toContain('Loading agents');
      expect(result.stdout).not.toMatch(/^\s*[◇o][ \t]*\r?$/m);
    }
    expect(existsSync(join(project, '.agents', 'skills', 'sample', 'SKILL.md'))).toBe(true);
  });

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

  it('deduplicates copied install paths for universal agents sharing the same directory', () => {
    const sourceDir = join(testDir, 'source');
    const skillDir = join(sourceDir, 'skills', 'shared-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---
name: shared-skill
description: Shared install path regression test
---

# Shared Skill
`
    );

    const projectDir = join(testDir, 'project');
    mkdirSync(projectDir, { recursive: true });

    const result = runCli(
      ['add', sourceDir, '-y', '--agent', 'codex', 'cursor', 'cline'],
      projectDir
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Installed 1 skill');
    expect(result.stdout).toContain('✓ shared-skill (copied)');
    expect(countPathLinesForSkill(result.stdout, 'shared-skill')).toBe(1);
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
      ['add', sourceDir, '-y', '--copy', '--agent', 'codex', 'cursor', 'openclaw'],
      projectDir
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('✓ multi-target-skill (copied)');
    expect(countPathLinesForSkill(result.stdout, 'multi-target-skill')).toBe(2);
  });

  it('reports the real copied destination in the summary box for non-canonical agents', () => {
    const sourceDir = join(testDir, 'source');
    const skillDir = join(sourceDir, 'summary-path-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---
name: summary-path-skill
description: Summary box path regression test
---

# Summary Path Skill
`
    );

    const projectDir = join(testDir, 'project');
    mkdirSync(projectDir, { recursive: true });

    // OpenClaw installs into `skills/`, not the canonical `.agents/skills`.
    const result = runCli(['add', sourceDir, '-y', '--copy', '--agent', 'openclaw'], projectDir);

    expect(result.exitCode).toBe(0);
    const summary = result.stdout.slice(0, result.stdout.indexOf('Installation complete'));
    expect(summary).toContain(join('skills', 'summary-path-skill'));
    expect(summary).not.toContain(join('.agents', 'skills', 'summary-path-skill'));
    expect(existsSync(join(projectDir, 'skills', 'summary-path-skill', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(projectDir, '.agents', 'skills', 'summary-path-skill'))).toBe(false);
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

  it('should not pick Eve alone for a global install in an Eve project', () => {
    const sourceDir = join(testDir, 'source');
    const skillDir = join(sourceDir, 'eve-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---\nname: eve-skill\ndescription: Global install from an Eve project\n---\n\n# Eve Skill\n`
    );

    const projectDir = join(testDir, 'project');
    const home = join(testDir, 'home');
    mkdirSync(join(projectDir, 'agent'), { recursive: true });
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(join(projectDir, 'package.json'), JSON.stringify({ dependencies: { eve: '1' } }));

    const result = runCli(['add', sourceDir, '-g', '-y', '--copy'], projectDir, { HOME: home });

    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).not.toContain('does not support global skill installation');
    expect(result.stdout).toMatch(/Skipping [^\n]*\bEve\b[^\n]*: no global skills directory/);
    expect(existsSync(join(home, '.agents', 'skills', 'eve-skill', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(projectDir, 'agent', 'skills', 'eve-skill'))).toBe(false);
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

    it('lets global --all override a named project-only agent', () => {
      const result = runCli(['add', source, '-g', '--agent', 'promptscript', '--all'], project, {
        HOME: agentHome,
      });
      const output = result.stdout + result.stderr;
      const supported = Object.values(agents).filter(
        (agent) => agent.globalSkillsDir !== undefined
      ).length;

      expect(result.exitCode).toBe(0);
      expect(output).toContain(`Installing to all ${supported} agents`);
      expect(output.match(/Skipping [^\n]*: no global skills directory/g)).toHaveLength(1);
      expect(output).not.toContain('does not support global skill installation');
      expect(existsSync(join(agentHome, '.agents', 'skills', 'scope-skill', 'SKILL.md'))).toBe(
        true
      );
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

  it('should filter skills by name with --skill flag', () => {
    // Create multiple test skills
    const skill1Dir = join(testDir, 'skills', 'skill-one');
    const skill2Dir = join(testDir, 'skills', 'skill-two');
    mkdirSync(skill1Dir, { recursive: true });
    mkdirSync(skill2Dir, { recursive: true });

    writeFileSync(
      join(skill1Dir, 'SKILL.md'),
      `---
name: skill-one
description: First skill
---
# Skill One
`
    );

    writeFileSync(
      join(skill2Dir, 'SKILL.md'),
      `---
name: skill-two
description: Second skill
---
# Skill Two
`
    );

    const result = runCli(['add', testDir, '--list', '--skill', 'skill-one'], testDir);
    // With --list, it should show only the filtered skill info
    expect(result.stdout).toContain('skill-one');
  });

  it.each([
    { selectors: ['CORE-*'], expected: ['core-one', 'core-two'] },
    { selectors: ['core-@(one|two)'], expected: ['core-one', 'core-two'] },
    {
      selectors: ['core-*', 'private-special'],
      expected: ['core-one', 'core-two', 'private-special'],
    },
  ])(
    'installs matching skills for glob selectors $selectors without exposing other internal skills',
    ({ selectors, expected }) => {
      const sourceDir = join(testDir, 'source');
      const projectDir = join(testDir, 'project');
      for (const name of ['core-one', 'core-two', 'core-internal', 'private-special', 'other']) {
        const skillDir = join(sourceDir, 'skills', name);
        mkdirSync(skillDir, { recursive: true });
        const internal = name === 'core-internal' || name === 'private-special';
        writeFileSync(
          join(skillDir, 'SKILL.md'),
          `---\nname: ${name}\ndescription: Test skill\n${internal ? 'metadata:\n  internal: true\n' : ''}---\n`
        );
      }
      mkdirSync(projectDir, { recursive: true });

      const result = runCli(
        ['add', sourceDir, '--skill', ...selectors, '--agent', 'universal', '-y'],
        projectDir,
        { INSTALL_INTERNAL_SKILLS: '0' }
      );

      expect(result.exitCode).toBe(0);
      for (const name of ['core-one', 'core-two', 'core-internal', 'private-special', 'other']) {
        expect(existsSync(join(projectDir, '.agents', 'skills', name, 'SKILL.md'))).toBe(
          expected.includes(name)
        );
      }
    }
  );

  it('prefers a literal skill name that also looks like a glob', () => {
    const sourceDir = join(testDir, 'source');
    const projectDir = join(testDir, 'project');
    for (const [index, name] of ['core[api]', 'corea'].entries()) {
      const dir = join(sourceDir, 'skills', 'candidate-' + index);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'SKILL.md'), "---\nname: '" + name + "'\ndescription: Test\n---\n");
    }
    mkdirSync(projectDir, { recursive: true });

    const result = runCli(
      ['add', sourceDir, '--skill', 'core[api]', '--agent', 'universal', '-y'],
      projectDir
    );

    expect(result.exitCode).toBe(0);
    const lock = JSON.parse(readFileSync(join(projectDir, 'skills-lock.json'), 'utf8'));
    expect(Object.keys(lock.skills)).toEqual(['core[api]']);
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

  it('should show error for invalid agent name', () => {
    // Create a test skill
    const skillDir = join(testDir, 'test-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---
name: test-skill
description: Test
---
# Test
`
    );

    const result = runCli(['add', testDir, '-y', '--agent', 'invalid-agent'], testDir);
    expect(result.stdout).toContain('Invalid agents');
    expect(result.exitCode).toBe(1);
  });

  it('should reject an invalid agent name before reading the source', () => {
    const missingSource = join(testDir, 'does-not-exist');

    const result = runCli(['add', missingSource, '--agent', 'claude_code'], testDir);
    expect(result.stdout).toContain('Invalid agents: claude_code');
    expect(result.stdout).not.toContain('Source:');
    expect(result.exitCode).toBe(1);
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
  it.each([
    ['claude', 'claude-code'],
    ['claude_code', 'claude-code'],
    ['cursor-cli', 'cursor'],
    ['copilot', 'github-copilot'],
    ['cursr', 'cursor'],
    ['windsrf', 'windsurf'],
  ])('should suggest the closest agent for --agent %s', (name, closest) => {
    const result = runCli(['add', join(testDir, 'does-not-exist'), '--agent', name], testDir);
    expect(result.stdout).toContain(`Invalid agents: ${name}`);
    expect(result.stdout).toContain(`Did you mean ${closest}?`);
    expect(result.exitCode).toBe(1);
  });

  it.each(['not-an-agent', 'code'])('should not suggest an agent for --agent %s', (name) => {
    const result = runCli(['add', join(testDir, 'does-not-exist'), '--agent', name], testDir);
    expect(result.stdout).toContain(`Invalid agents: ${name}`);
    expect(result.stdout).not.toContain('Did you mean');
  });

  it('should support add command alias a', () => {
    const resultA = runCli(['a'], testDir);
    expect(resultA.stdout).toContain('Missing required argument: source');
  });

  it('should restore from lock file with i/install and no source', () => {
    for (const command of ['i', 'install']) {
      const result = runCli([command, '--no-frozen-lockfile'], testDir);
      expect(result.stdout).toContain('No project skills found in skills-lock.json');
      expect(result.stdout).not.toContain('Missing required argument: source');
    }
  });

  it('should add with i/install when a source is given', () => {
    for (const command of ['i', 'install']) {
      const result = runCli([command, './missing-skill', '-y'], testDir);
      expect(result.stdout).toContain('Local path does not exist');
      expect(result.stdout).not.toContain('skills-lock.json');
    }
  });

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

    it('should output one entry per skill for multi-skill installs', () => {
      const sourceDir = join(testDir, 'source');
      const projectDir = join(testDir, 'project');
      writeSkill(sourceDir, 'skill-one');
      writeSkill(sourceDir, 'skill-two');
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
          'skill-two',
          '--json',
        ],
        projectDir,
        noDetectedAgentEnv
      );

      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.stdout.trim());
      expect(parsed.length).toBe(2);
      const names = parsed.map((e: any) => e.name);
      expect(names).toContain('skill-one');
      expect(names).toContain('skill-two');
      expect(parsed.every((e: any) => e.status === 'installed')).toBe(true);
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

    it('should emit a failed entry and parseable array for a bad source', () => {
      const result = runCli(
        ['add', './definitely-missing-path', '-y', '--json'],
        testDir,
        noDetectedAgentEnv
      );

      expect(result.exitCode).toBe(1);
      const parsed = JSON.parse(result.stdout.trim());
      expect(Array.isArray(parsed)).toBe(true);
      expect(parsed.length).toBe(1);
      expect(parsed[0].status).toBe('failed');
      expect(parsed[0].error).toContain('Local path does not exist');
      // Human error text goes to stderr, never stdout
      expect(result.stderr).toContain('Local path does not exist');
    });

    it('should fail cleanly instead of prompting when --json is used without -y', () => {
      const sourceDir = join(testDir, 'source');
      writeSkill(sourceDir, 'skill-one');

      const result = runCli(['add', sourceDir, '--json'], testDir, noDetectedAgentEnv);

      expect(result.exitCode).toBe(1);
      const parsed = JSON.parse(result.stdout.trim());
      expect(Array.isArray(parsed)).toBe(true);
      expect(result.stderr).toContain('--yes');
    });

    it('should emit a parseable array when source is missing', () => {
      const result = runCli(['add', '--json'], testDir, noDetectedAgentEnv);

      expect(result.exitCode).toBe(1);
      const parsed = JSON.parse(result.stdout.trim());
      expect(Array.isArray(parsed)).toBe(true);
      expect(parsed[0].status).toBe('failed');
      expect(result.stderr).toContain('Missing required argument: source');
    });

    it('should emit a parseable array when flag parsing fails', () => {
      const result = runCli(
        ['add', 'some/source', '--json', '-y', '--metadata', 'not-json'],
        testDir,
        noDetectedAgentEnv
      );

      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout.trim())).toEqual([]);
      expect(result.stderr).toContain('--metadata must be valid JSON');
    });
  });

  describe('internal skills', () => {
    it('should skip internal skills by default', () => {
      // Create an internal skill
      const skillDir = join(testDir, 'internal-skill');
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        `---
name: internal-skill
description: An internal skill
metadata:
  internal: true
---

# Internal Skill

This is an internal skill.
`
      );

      const result = runCli(['add', testDir, '--list'], testDir);
      expect(result.stdout).not.toContain('internal-skill');
    });

    it('should show internal skills when INSTALL_INTERNAL_SKILLS=1', () => {
      // Create an internal skill
      const skillDir = join(testDir, 'internal-skill');
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        `---
name: internal-skill
description: An internal skill
metadata:
  internal: true
---

# Internal Skill

This is an internal skill.
`
      );

      const result = runCli(['add', testDir, '--list'], testDir, {
        INSTALL_INTERNAL_SKILLS: '1',
      });
      expect(result.stdout).toContain('internal-skill');
      expect(result.stdout).toContain('An internal skill');
    });

    it('should show internal skills when INSTALL_INTERNAL_SKILLS=true', () => {
      // Create an internal skill
      const skillDir = join(testDir, 'internal-skill');
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        `---
name: internal-skill
description: An internal skill
metadata:
  internal: true
---

# Internal Skill

This is an internal skill.
`
      );

      const result = runCli(['add', testDir, '--list'], testDir, {
        INSTALL_INTERNAL_SKILLS: 'true',
      });
      expect(result.stdout).toContain('internal-skill');
    });

    it('should show non-internal skills alongside internal when env var is set', () => {
      // Create both internal and non-internal skills
      const internalDir = join(testDir, 'skills', 'internal-skill');
      const publicDir = join(testDir, 'skills', 'public-skill');
      mkdirSync(internalDir, { recursive: true });
      mkdirSync(publicDir, { recursive: true });

      writeFileSync(
        join(internalDir, 'SKILL.md'),
        `---
name: internal-skill
description: An internal skill
metadata:
  internal: true
---
# Internal Skill
`
      );

      writeFileSync(
        join(publicDir, 'SKILL.md'),
        `---
name: public-skill
description: A public skill
---
# Public Skill
`
      );

      // Without env var - only public skill visible
      const resultWithout = runCli(['add', testDir, '--list'], testDir);
      expect(resultWithout.stdout).toContain('public-skill');
      expect(resultWithout.stdout).not.toContain('internal-skill');

      // With env var - both visible
      const resultWith = runCli(['add', testDir, '--list'], testDir, {
        INSTALL_INTERNAL_SKILLS: '1',
      });
      expect(resultWith.stdout).toContain('public-skill');
      expect(resultWith.stdout).toContain('internal-skill');
    });

    it('should not treat metadata.internal: false as internal', () => {
      const skillDir = join(testDir, 'not-internal-skill');
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        `---
name: not-internal-skill
description: Explicitly not internal
metadata:
  internal: false
---
# Not Internal
`
      );

      const result = runCli(['add', testDir, '--list'], testDir);
      expect(result.stdout).toContain('not-internal-skill');
    });

    it('should not include internal skills for the --skill wildcard', () => {
      const internalDir = join(testDir, 'skills', 'internal-skill');
      const publicDir = join(testDir, 'skills', 'public-skill');
      mkdirSync(internalDir, { recursive: true });
      mkdirSync(publicDir, { recursive: true });

      writeFileSync(
        join(internalDir, 'SKILL.md'),
        `---
name: internal-skill
description: An internal skill
metadata:
  internal: true
---
# Internal Skill
`
      );
      writeFileSync(
        join(publicDir, 'SKILL.md'),
        `---
name: public-skill
description: A public skill
---
# Public Skill
`
      );

      const result = runCli(['add', testDir, '--skill', '*', '--list'], testDir);
      expect(result.stdout).toContain('public-skill');
      expect(result.stdout).not.toContain('internal-skill');
    });

    it('should include internal skills when explicitly requested by name', () => {
      const internalDir = join(testDir, 'skills', 'internal-skill');
      mkdirSync(internalDir, { recursive: true });
      writeFileSync(
        join(internalDir, 'SKILL.md'),
        `---
name: internal-skill
description: An internal skill
metadata:
  internal: true
---
# Internal Skill
`
      );

      const result = runCli(['add', testDir, '--skill', 'internal-skill', '--list'], testDir);
      expect(result.stdout).toContain('internal-skill');
    });

    it('should include internal skills for the wildcard when INSTALL_INTERNAL_SKILLS=1', () => {
      const internalDir = join(testDir, 'skills', 'internal-skill');
      mkdirSync(internalDir, { recursive: true });
      writeFileSync(
        join(internalDir, 'SKILL.md'),
        `---
name: internal-skill
description: An internal skill
metadata:
  internal: true
---
# Internal Skill
`
      );

      const result = runCli(['add', testDir, '--skill', '*', '--list'], testDir, {
        INSTALL_INTERNAL_SKILLS: '1',
      });
      expect(result.stdout).toContain('internal-skill');
    });

    it('should skip string metadata.internal: "true" skills by default', () => {
      const skillDir = join(testDir, 'string-internal-skill');
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        `---
name: string-internal-skill
description: A string-internal skill
metadata:
  internal: "true"
---

# String Internal Skill

This is an internal skill.
`
      );

      const result = runCli(['add', testDir, '--list'], testDir);
      expect(result.stdout).not.toContain('string-internal-skill');
    });
  });
});

describe('getLockSource', () => {
  it('preserves git@ SSH URLs for lock files', () => {
    expect(getLockSource('git@github.com:owner/repo.git', 'owner/repo')).toBe(
      'git@github.com:owner/repo.git'
    );
  });

  it('preserves ssh:// SSH URLs for lock files', () => {
    expect(getLockSource('ssh://git@stash.myrepo.com:7999/my/skills.git', 'my/skills')).toBe(
      'ssh://git@stash.myrepo.com:7999/my/skills.git'
    );
  });

  it('keeps normalized owner/repo for GitHub HTTPS remotes', () => {
    expect(getLockSource('https://github.com/owner/repo.git', 'owner/repo')).toBe('owner/repo');
  });

  it('preserves self-hosted HTTPS Git URLs for lock files', () => {
    expect(getLockSource('https://gitlab.example.com/acme/skills.git', 'acme/skills')).toBe(
      'https://gitlab.example.com/acme/skills.git'
    );
  });

  it('preserves gitlab.com HTTPS URLs for lock files', () => {
    expect(getLockSource('https://gitlab.com/acme/skills.git', 'acme/skills')).toBe(
      'https://gitlab.com/acme/skills.git'
    );
  });
});

describe('getProjectLockSourceUrl', () => {
  it('records sourceUrl for self-hosted GitLab HTTPS sources installed into project locks', () => {
    expect(getProjectLockSourceUrl('git', 'https://gitlab.example.com/acme/skills.git')).toBe(
      'https://gitlab.example.com/acme/skills.git'
    );
  });

  it('records sourceUrl for GitLab sources installed into project locks', () => {
    expect(getProjectLockSourceUrl('gitlab', 'https://gitlab.com/acme/skills.git')).toBe(
      'https://gitlab.com/acme/skills.git'
    );
  });

  it('keeps GitHub project locks compatible with existing shorthand entries', () => {
    expect(getProjectLockSourceUrl('github', 'https://github.com/owner/repo.git')).toBeUndefined();
  });
});

describe('defaultInstallMode', () => {
  it.each<[InstallTarget[], boolean, 'copy' | 'symlink']>([
    [[{ agent: 'antigravity' }, { agent: 'codex' }], true, 'symlink'],
    [[{ agent: 'antigravity' }, { agent: 'codex' }], false, 'copy'],
    [[{ agent: 'antigravity' }, { agent: 'antigravity-cli' }], true, 'copy'],
    [[{ agent: 'codex' }, { agent: 'cursor' }], true, 'copy'],
    [[{ agent: 'codex' }, { agent: 'claude-code' }], true, 'symlink'],
    [[{ agent: 'codex' }, { agent: 'claude-code' }], false, 'symlink'],
    [[{ agent: 'antigravity' }], true, 'copy'],
    [[{ agent: 'eve' }, { agent: 'eve', subagent: 'research' }], false, 'copy'],
    [[{ agent: 'codex' }, { agent: 'eve', subagent: 'research' }], false, 'symlink'],
  ])('%j global=%s -> %s', (targets, global, mode) => {
    expect(defaultInstallMode(targets, global)).toBe(mode);
  });
});

describe('buildSummaryPathLines', () => {
  const cwd = resolve('/project');
  const format = (targets: InstallTarget[], mode: 'copy' | 'symlink') =>
    buildSummaryPathLines('my-skill', targets, mode, false, cwd).map((line) =>
      stripAnsi(line).replace(/\\/g, '/')
    );

  it('uses each agent install dir and deduplicates shared dirs in copy mode', () => {
    expect(format([{ agent: 'openclaw' }], 'copy')).toEqual(['./skills/my-skill']);
    expect(
      format([{ agent: 'codex' }, { agent: 'cursor' }, { agent: 'openclaw' }], 'copy')
    ).toEqual(['./.agents/skills/my-skill', './skills/my-skill']);
  });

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

  it('returns false for missing or non-record metadata', () => {
    expect(isInternalSkill(undefined)).toBe(false);
    expect(isInternalSkill(null)).toBe(false);
    expect(isInternalSkill('internal')).toBe(false);
    expect(isInternalSkill({})).toBe(false);
  });
});

describe('shouldInstallInternalSkills', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('should return false when INSTALL_INTERNAL_SKILLS is not set', () => {
    delete process.env.INSTALL_INTERNAL_SKILLS;
    expect(shouldInstallInternalSkills()).toBe(false);
  });

  it('should return true when INSTALL_INTERNAL_SKILLS=1', () => {
    process.env.INSTALL_INTERNAL_SKILLS = '1';
    expect(shouldInstallInternalSkills()).toBe(true);
  });

  it('should return true when INSTALL_INTERNAL_SKILLS=true', () => {
    process.env.INSTALL_INTERNAL_SKILLS = 'true';
    expect(shouldInstallInternalSkills()).toBe(true);
  });

  it('should return false for other values', () => {
    process.env.INSTALL_INTERNAL_SKILLS = '0';
    expect(shouldInstallInternalSkills()).toBe(false);

    process.env.INSTALL_INTERNAL_SKILLS = 'false';
    expect(shouldInstallInternalSkills()).toBe(false);

    process.env.INSTALL_INTERNAL_SKILLS = 'yes';
    expect(shouldInstallInternalSkills()).toBe(false);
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

  it('should parse --all flag', () => {
    const result = parseAddOptions(['source', '--all']);
    expect(result.source).toEqual(['source']);
    expect(result.options.all).toBe(true);
  });

  it('should parse --skill with wildcard', () => {
    const result = parseAddOptions(['source', '--skill', '*']);
    expect(result.source).toEqual(['source']);
    expect(result.options.skill).toEqual(['*']);
  });

  it('should parse --agent with wildcard', () => {
    const result = parseAddOptions(['source', '--agent', '*']);
    expect(result.source).toEqual(['source']);
    expect(result.options.agent).toEqual(['*']);
  });

  it('should parse --skill wildcard with specific agents', () => {
    const result = parseAddOptions(['source', '--skill', '*', '--agent', 'claude-code']);
    expect(result.source).toEqual(['source']);
    expect(result.options.skill).toEqual(['*']);
    expect(result.options.agent).toEqual(['claude-code']);
  });

  it('should parse --agent wildcard with specific skills', () => {
    const result = parseAddOptions(['source', '--agent', '*', '--skill', 'my-skill']);
    expect(result.source).toEqual(['source']);
    expect(result.options.agent).toEqual(['*']);
    expect(result.options.skill).toEqual(['my-skill']);
  });

  it('should parse combined flags with wildcards', () => {
    const result = parseAddOptions(['source', '-g', '--skill', '*', '-y']);
    expect(result.source).toEqual(['source']);
    expect(result.options.global).toBe(true);
    expect(result.options.skill).toEqual(['*']);
    expect(result.options.yes).toBe(true);
  });

  it('should parse --full-depth flag', () => {
    const result = parseAddOptions(['source', '--full-depth']);
    expect(result.source).toEqual(['source']);
    expect(result.options.fullDepth).toBe(true);
  });

  it('should parse --json flag', () => {
    const result = parseAddOptions(['source', '--json']);
    expect(result.source).toEqual(['source']);
    expect(result.options.json).toBe(true);
  });

  it('should parse --json alongside other flags', () => {
    const result = parseAddOptions(['source', '--json', '-y', '--skill', 'my-skill']);
    expect(result.options.json).toBe(true);
    expect(result.options.yes).toBe(true);
    expect(result.options.skill).toEqual(['my-skill']);
  });

  it('should parse --full-depth with other flags', () => {
    const result = parseAddOptions(['source', '--full-depth', '--list', '-g']);
    expect(result.source).toEqual(['source']);
    expect(result.options.fullDepth).toBe(true);
    expect(result.options.list).toBe(true);
    expect(result.options.global).toBe(true);
  });

  it('should parse valid JSON metadata', () => {
    const metadata = '{"origin":"workflow","runId":42}';
    const result = parseAddOptions(['source', '--metadata', metadata]);

    expect(result.source).toEqual(['source']);
    expect(result.options.metadata).toBe(metadata);
    expect(result.errors).toEqual([]);
  });

  it('should reject invalid JSON metadata', () => {
    const result = parseAddOptions(['source', '--metadata', '{not-json}']);

    expect(result.options.metadata).toBeUndefined();
    expect(result.errors.map((e) => e.message)).toEqual(['--metadata must be valid JSON']);
  });

  it('should reject a missing metadata value', () => {
    const result = parseAddOptions(['source', '--metadata']);

    expect(result.errors.map((e) => e.message)).toEqual(['--metadata requires a JSON value']);
  });

  it('should parse a single --subagent value', () => {
    const result = parseAddOptions(['source', '--subagent', 'research']);
    expect(result.source).toEqual(['source']);
    expect(result.options.subagent).toEqual(['research']);
  });

  it('should parse multiple --subagent values', () => {
    const result = parseAddOptions(['source', '--subagent', 'root', 'research', 'writer']);
    expect(result.source).toEqual(['source']);
    expect(result.options.subagent).toEqual(['root', 'research', 'writer']);
  });

  it('should parse --subagent alongside other flags', () => {
    const result = parseAddOptions(['source', '--subagent', 'research', '-y']);
    expect(result.source).toEqual(['source']);
    expect(result.options.subagent).toEqual(['research']);
    expect(result.options.yes).toBe(true);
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

  it('should skip find-skills prompt when -y flag is passed', () => {
    // Create a test skill
    const skillDir = join(testDir, 'test-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---
name: yes-flag-test-skill
description: A test skill for -y flag testing
---

# Yes Flag Test Skill

This is a test skill for -y flag mode testing.
`
    );

    // Run with -y flag - should complete without hanging
    const result = runCli(['add', testDir, '-g', '-y', '--skill', 'yes-flag-test-skill'], testDir);

    // Should not contain the find-skills prompt
    expect(result.stdout).not.toContain('Install the find-skills skill');
    expect(result.stdout).not.toContain("One-time prompt - you won't be asked again");
    // Should complete successfully
    expect(result.exitCode).toBe(0);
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

  it('parses --gitignore before or after source without consuming source', () => {
    expect(parseAddOptions(['owner/repo', '--gitignore'])).toMatchObject({
      source: ['owner/repo'],
      options: { gitignore: true },
      errors: [],
    });
    expect(parseAddOptions(['--gitignore', 'owner/repo'])).toMatchObject({
      source: ['owner/repo'],
      options: { gitignore: true },
      errors: [],
    });
    expect(parseAddOptions(['owner/repo', '--gitignore=true']).errors).toHaveLength(1);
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

  it('merges into existing managed block, works in --copy mode, and survives skills sync', () => {
    execFileSync('git', ['init', '-q'], { cwd: projectDir });
    writeFileSync(join(projectDir, '.gitignore'), 'node_modules/\n');

    expect(
      runCli(
        [
          'add',
          sourceDir,
          '--skill',
          'alpha',
          '-a',
          'claude-code',
          'universal',
          '-y',
          '--gitignore',
        ],
        projectDir
      ).exitCode
    ).toBe(0);

    expect(
      runCli(
        ['add', sourceDir, '--skill', 'beta', '-a', 'claude-code', '--copy', '-y', '--gitignore'],
        projectDir
      ).exitCode
    ).toBe(0);

    expect(readFileSync(join(projectDir, '.gitignore'), 'utf-8')).toBe(
      [
        'node_modules/',
        '',
        '# skills:start',
        '/.agents/skills/alpha',
        '/.claude/skills/alpha',
        '/.claude/skills/beta',
        '# skills:end',
        '',
      ].join('\n')
    );

    // Running `skills sync` afterwards must keep entries added via `skills add --gitignore`.
    writeFileSync(
      join(projectDir, 'package.json'),
      JSON.stringify({ name: 'test-project', dependencies: { 'my-lib': '*' } })
    );
    mkdirSync(join(projectDir, 'node_modules', 'my-lib', 'skills', 'synced'), { recursive: true });
    writeFileSync(
      join(projectDir, 'node_modules', 'my-lib', 'package.json'),
      JSON.stringify({ name: 'my-lib', version: '1.0.0' })
    );
    writeFileSync(
      join(projectDir, 'node_modules', 'my-lib', 'skills', 'synced', 'SKILL.md'),
      '---\nname: synced\ndescription: Synced skill\n---\n'
    );

    expect(runCli(['sync', '-y', '-a', 'claude-code'], projectDir).exitCode).toBe(0);
    expect(readFileSync(join(projectDir, '.gitignore'), 'utf-8')).toBe(
      [
        'node_modules/',
        '',
        '# skills:start',
        '/.agents/skills/alpha',
        '/.agents/skills/synced',
        '/.claude/skills/alpha',
        '/.claude/skills/beta',
        '/.claude/skills/synced',
        '# skills:end',
        '',
      ].join('\n')
    );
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

  it('does not touch project .gitignore for --global installs', () => {
    const fakeHome = join(testDir, 'home');
    mkdirSync(fakeHome, { recursive: true });

    const result = runCli(
      ['add', sourceDir, '--skill', 'alpha', '-g', '-a', 'universal', '-y', '--gitignore'],
      projectDir,
      { HOME: fakeHome, USERPROFILE: fakeHome }
    );

    expect(result.exitCode).toBe(0);
    expect(existsSync(join(projectDir, '.gitignore'))).toBe(false);
  });

  it('works with --json and --quiet without polluting output', () => {
    const jsonRun = runCli(
      ['add', sourceDir, '--skill', 'alpha', '-a', 'universal', '-y', '--json', '--gitignore'],
      projectDir
    );
    expect(jsonRun.exitCode).toBe(0);
    const parsed = JSON.parse(jsonRun.stdout);
    expect(parsed).toMatchObject([{ name: 'alpha', status: 'installed' }]);
    expect(readFileSync(join(projectDir, '.gitignore'), 'utf-8')).toBe(
      '# skills:start\n/.agents/skills/alpha\n# skills:end\n'
    );

    const quietRun = runCli(
      ['add', sourceDir, '--skill', 'beta', '-a', 'universal', '-y', '--quiet', '--gitignore'],
      projectDir
    );
    expect(quietRun.exitCode).toBe(0);
    expect(quietRun.stdout).toBe('');
    expect(quietRun.stderr).toBe('');
    expect(readFileSync(join(projectDir, '.gitignore'), 'utf-8')).toBe(
      '# skills:start\n/.agents/skills/alpha\n/.agents/skills/beta\n# skills:end\n'
    );
  });

  it('does not touch .gitignore when --gitignore is not passed', () => {
    execFileSync('git', ['init', '-q'], { cwd: projectDir });

    const result = runCli(
      ['add', sourceDir, '--skill', 'alpha', '-a', 'universal', '-y'],
      projectDir
    );

    expect(result.exitCode).toBe(0);
    expect(existsSync(join(projectDir, '.gitignore'))).toBe(false);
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
});

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import { pathToFileURL } from 'url';
import { runCli } from '../src/utils/test-utils.ts';

// #1718: update refreshes a skill where it is installed and adds no agent links.
describe('update placement', () => {
  let root: string;
  let project: string;
  let repo: string;

  const publish = (body: string) => {
    writeFileSync(
      join(repo, 'skills', 'alpha', 'SKILL.md'),
      `---\nname: alpha\ndescription: alpha\n---\n${body}\n`
    );
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
        cwd: repo,
        stdio: 'ignore',
      });
    git('add', '.');
    git('commit', '-q', '-m', body);
  };
  const add = (...flags: string[]) =>
    runCli(
      [
        'add',
        pathToFileURL(repo).href,
        '--skill',
        'alpha',
        '-a',
        'claude-code',
        'universal',
        '-y',
        ...flags,
      ],
      project
    );
  /** Install, let a new agent appear in the project, then update to v2. */
  const updateAfterNewAgent = () => {
    mkdirSync(join(project, '.continue'));
    publish('v2');
    expect(runCli(['update', '-y'], project).exitCode).toBe(0);
  };
  const skillMd = (dir: string) => readFileSync(join(project, dir, 'SKILL.md'), 'utf-8');

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'skills-update-placement-'));
    project = join(root, 'project');
    repo = join(root, 'repo');
    mkdirSync(join(repo, 'skills', 'alpha'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    publish('v1');
    mkdirSync(join(project, '.claude'), { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('refreshes the shared copy without linking newly detected agents', () => {
    expect(add().exitCode).toBe(0);
    updateAfterNewAgent();

    expect(existsSync(join(project, '.continue', 'skills', 'alpha'))).toBe(false);
    expect(lstatSync(join(project, '.claude', 'skills', 'alpha')).isSymbolicLink()).toBe(true);
    expect(skillMd('.claude/skills/alpha')).toContain('v2');
  });

  it('refreshes only the agent folders that hold a copy', () => {
    expect(add('--copy').exitCode).toBe(0);
    updateAfterNewAgent();

    expect(existsSync(join(project, '.continue', 'skills', 'alpha'))).toBe(false);
    expect(lstatSync(join(project, '.claude', 'skills', 'alpha')).isSymbolicLink()).toBe(false);
    expect(skillMd('.claude/skills/alpha')).toContain('v2');
    expect(skillMd('.agents/skills/alpha')).toContain('v2');
  });

  it('finds a renamed skill under its installed name', () => {
    expect(add('--rename', 'beta').exitCode).toBe(0);
    updateAfterNewAgent();

    expect(existsSync(join(project, '.continue', 'skills', 'beta'))).toBe(false);
    expect(skillMd('.claude/skills/beta')).toContain('v2');
  });
});

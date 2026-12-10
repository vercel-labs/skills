import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/utils/test-utils.ts';

describe('update restores locked skills missing from disk', () => {
  let root: string;
  let project: string;
  let repoUrl: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'skills-update-missing-'));
    project = join(root, 'project');
    const repo = join(root, 'repo');
    mkdirSync(join(repo, 'skills', 'alpha'), { recursive: true });
    writeFileSync(
      join(repo, 'skills', 'alpha', 'SKILL.md'),
      '---\nname: alpha\ndescription: alpha\n---\n# alpha\n'
    );
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
        cwd: repo,
        stdio: 'ignore',
      });
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'skills');
    repoUrl = pathToFileURL(repo).href;
    mkdirSync(join(project, '.claude'), { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // A single non-universal agent gets a copy, so no .agents/skills canonical dir exists.
  const skillDir = () => join(project, '.claude', 'skills', 'alpha');
  const add = () =>
    runCli(['add', repoUrl, '--skill', 'alpha', '-a', 'claude-code', '-y'], project);
  const update = () => runCli(['update', '-y'], project);

  it('reinstalls a project skill whose folder was deleted', () => {
    expect(add().exitCode).toBe(0);
    rmSync(skillDir(), { recursive: true });

    const result = update();

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Updated alpha');
    expect(existsSync(join(skillDir(), 'SKILL.md'))).toBe(true);
  });
});

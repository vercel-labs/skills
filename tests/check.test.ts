import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/utils/test-utils.ts';

describe('check', () => {
  let root: string;
  let project: string;
  let repo: string;

  const writeUpstream = (body: string) => {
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

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'skills-check-'));
    project = join(root, 'project');
    repo = join(root, 'repo');
    mkdirSync(join(repo, 'skills', 'alpha'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    writeUpstream('v1');
    mkdirSync(join(project, '.claude'), { recursive: true });
    const url = pathToFileURL(repo).href;
    expect(
      runCli(['add', url, '--skill', 'alpha', '-a', 'claude-code', '-y'], project).exitCode
    ).toBe(0);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('reports a skill whose installed files differ from the lock', () => {
    const skillMd = join(project, '.claude', 'skills', 'alpha', 'SKILL.md');
    writeFileSync(skillMd, readFileSync(skillMd, 'utf-8') + 'edited\n');

    const result = runCli(['check'], project);

    expect(result.stdout).toContain('alpha has local changes');
    expect(result.stdout).not.toContain('alpha has an update');
    expect(readFileSync(skillMd, 'utf-8')).toContain('edited');
    expect(result.exitCode).toBe(1);
  });
});

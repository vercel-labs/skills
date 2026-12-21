import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/utils/test-utils.ts';

describe('add --rename', { timeout: 30000 }, () => {
  let root: string;
  let repo: string;
  let project: string;
  let home: string;
  let repoUrl: string;

  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd: repo,
      stdio: 'ignore',
    });

  function writeUpstream(name: string, body: string): void {
    mkdirSync(join(repo, 'skills', name), { recursive: true });
    writeFileSync(
      join(repo, 'skills', name, 'SKILL.md'),
      `---\nname: ${name}\ndescription: the ${name} skill\nlicense: MIT\n---\n${body}\n`
    );
  }

  function commit(): void {
    git('add', '.');
    git('commit', '-q', '-m', 'skills');
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'skills-rename-'));
    repo = join(root, 'repo');
    project = join(root, 'project');
    home = join(root, 'home');
    mkdirSync(repo, { recursive: true });
    mkdirSync(join(project, '.claude'), { recursive: true });
    mkdirSync(home, { recursive: true });
    writeUpstream('alpha', '# alpha v1');
    writeUpstream('gamma', '# gamma');
    git('init', '-q');
    commit();
    repoUrl = pathToFileURL(repo).href;
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const cli = (args: string[]) => runCli(args, project, { HOME: home });
  // Git on Windows checks the clone out with CRLF; the rewrite keeps the file's line endings.
  const readText = (path: string) => readFileSync(path, 'utf-8').replace(/\r\n/g, '\n');
  // A single non-universal agent gets a copy in its own directory.
  const claudeSkill = (name: string) => join(project, '.claude', 'skills', name, 'SKILL.md');
  // Restore re-fetches git sources by URL + subpath, which file:// repos do not
  // support, so restore tests install from the local path instead.
  it.each(['alpha', 'Beta'])('restores %s renamed to beta with --frozen-lockfile', (source) => {
    writeUpstream(source, '# source');
    const added = cli([
      'add',
      repo,
      '--skill',
      source,
      '--rename',
      'beta',
      '-a',
      'claude-code',
      '-y',
    ]);
    expect(added.exitCode).toBe(0);
    rmSync(join(project, '.claude', 'skills'), { recursive: true });

    const result = cli(['experimental_install', '--agent', 'claude-code', '--frozen-lockfile']);

    expect(result.exitCode).toBe(0);
    expect(readText(claudeSkill('beta'))).toContain('name: beta\n');
  });

  it('refuses to rename more than one skill', () => {
    const result = cli(['add', repoUrl, '--all', '--rename', 'beta']);

    expect(result.exitCode).toBe(1);
    expect(result.stdout + result.stderr).toContain('--rename installs one skill');
    expect(existsSync(join(project, 'skills-lock.json'))).toBe(false);
  });

  const missing = {
    name: 'missing',
    status: 'skipped',
    reason: 'No matching skill found in source',
  };
  const excluded = { name: 'beta', status: 'skipped', reason: 'Excluded by --exclude' };
  it.each([
    { selectors: ['alpha', 'gamma', 'missing'], skipped: [missing] },
    {
      selectors: ['alpha', 'beta', 'gamma', 'missing', '--exclude', 'beta'],
      skipped: [excluded, missing],
    },
  ])('reports a rename failure after selecting $selectors', ({ selectors, skipped }) => {
    writeUpstream('beta', '# beta');
    const result = cli([
      'add',
      repo,
      '--skill',
      ...selectors,
      '--rename',
      'renamed',
      '-a',
      'universal',
      '-y',
      '--json',
    ]);

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual([
      ...skipped,
      { status: 'failed', error: expect.stringContaining('--rename installs one skill') },
    ]);
    expect(existsSync(join(project, 'skills-lock.json'))).toBe(false);
  });
});

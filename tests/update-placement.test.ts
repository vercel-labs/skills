import { execFileSync } from 'child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli, runCliAsync } from '../src/utils/test-utils.ts';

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

  it.each([
    { rule: 'exclude: [claude-code]', flags: [] },
    { rule: 'include: [codex]', flags: ['--copy'] },
  ])('respects $rule when restoring a missing skill', ({ rule, flags }) => {
    writeFileSync(join(project, 'skills.config.yaml'), `agents:\n  ${rule}\n`);
    const added = runCli(['add', pathToFileURL(repo).href, '-a', 'codex', '-y', ...flags], project);
    expect(added.exitCode, added.stderr).toBe(0);
    rmSync(join(project, '.agents', 'skills', 'alpha'), { recursive: true });

    const updated = runCli(['update', '-p', '-y'], project);
    expect(updated.exitCode, updated.stderr).toBe(0);
    expect(skillMd('.agents/skills/alpha')).toContain('v1');
    const lock = JSON.parse(readFileSync(join(project, 'skills-lock.json'), 'utf8'));
    expect(lock.skills.alpha).toBeDefined();
    expect(() => lstatSync(join(project, '.claude', 'skills', 'alpha'))).toThrow(
      expect.objectContaining({ code: 'ENOENT' })
    );
  });

  it('refreshes a root-only Eve install alongside Universal without adding other agents', () => {
    mkdirSync(join(project, 'agent'), { recursive: true });
    writeFileSync(join(project, 'package.json'), JSON.stringify({ dependencies: { eve: '1' } }));
    const installed = runCli(
      ['add', pathToFileURL(repo).href, '--skill', 'alpha', '-a', 'eve', 'universal', '-y'],
      project
    );
    expect(installed.exitCode, installed.stderr).toBe(0);
    updateAfterNewAgent();

    expect(existsSync(join(project, '.continue', 'skills', 'alpha'))).toBe(false);
    expect(skillMd('.agents/skills/alpha')).toContain('v2');
    expect(skillMd('agent/skills/alpha')).toContain('v2');
  });

  it('refreshes a copied agent skill after install --copy without recording the mode', () => {
    mkdirSync(join(project, '.continue'));
    const added = runCli(
      [
        'add',
        pathToFileURL(repo).href,
        '--skill',
        'alpha',
        '-a',
        'claude-code',
        'continue',
        'universal',
        '-y',
      ],
      project
    );
    expect(added.exitCode, added.stderr).toBe(0);
    expect(lstatSync(join(project, '.claude/skills/alpha')).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(project, '.continue/skills/alpha')).isSymbolicLink()).toBe(true);
    const lockPath = join(project, 'skills-lock.json');
    const before = readFileSync(lockPath, 'utf8');
    const restored = runCli(['install', '--copy', '-a', 'claude-code'], project);
    expect(restored.exitCode, restored.stderr).toBe(0);
    expect(lstatSync(join(project, '.claude/skills/alpha')).isDirectory()).toBe(true);
    expect(readFileSync(lockPath, 'utf8')).toBe(before);
    expect(JSON.parse(before).skills.alpha.installMode).toBeUndefined();
    expect(skillMd('.claude/skills/alpha')).toContain('v1');
    expect(skillMd('.agents/skills/alpha')).toContain('v1');

    mkdirSync(join(project, '.adal'));
    publish('v2');
    expect(runCli(['update', '-y'], project).exitCode).toBe(0);

    expect(skillMd('.agents/skills/alpha')).toContain('v2');
    expect(skillMd('.claude/skills/alpha')).toContain('v2');
    expect(skillMd('.continue/skills/alpha')).toContain('v2');
    expect(lstatSync(join(project, '.continue/skills/alpha')).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(project, '.claude/skills/alpha')).isSymbolicLink()).toBe(false);
    expect(existsSync(join(project, '.adal/skills/alpha'))).toBe(false);
    expect(JSON.parse(readFileSync(lockPath, 'utf8')).skills.alpha.installMode).toBeUndefined();
  });

  it('refreshes both plugin directories after install --copy and keeps other agents on the nested skill', () => {
    const plugin = join(repo, 'skills/bundle');
    mkdirSync(join(plugin, '.claude-plugin'), { recursive: true });
    mkdirSync(join(plugin, 'skills/inner'), { recursive: true });
    writeFileSync(join(plugin, '.claude-plugin/plugin.json'), '{"name":"bundle"}');
    writeFileSync(
      join(plugin, 'skills/inner/SKILL.md'),
      '---\nname: inner\ndescription: inner\n---\n'
    );
    writeFileSync(join(plugin, 'hook'), 'v1');
    publish('with plugin');
    const added = runCli(
      ['add', pathToFileURL(repo).href, '-s', 'inner', '-a', 'claude-code', 'universal', '-y'],
      project
    );
    expect(added.exitCode, added.stderr).toBe(0);
    const copied = runCli(['install', '--copy', '-a', 'claude-code'], project);
    expect(copied.exitCode, copied.stderr).toBe(0);
    const lock = () =>
      JSON.parse(readFileSync(join(project, 'skills-lock.json'), 'utf8')).skills.inner;
    const before = lock();
    writeFileSync(join(plugin, 'hook'), 'v2');
    publish('new hook');
    const updated = runCli(['update', '-p', '-y'], project);
    expect(updated.exitCode, updated.stderr).toBe(0);
    for (const agent of ['.claude', '.agents']) {
      const path = join(project, agent, 'skills/bundle');
      expect(lstatSync(path).isDirectory()).toBe(true);
      expect(readFileSync(join(path, 'hook'), 'utf8')).toBe('v2');
    }
    expect(skillMd('.agents/skills/inner')).toContain('name: inner');
    expect(lock().pluginHash).not.toBe(before.pluginHash);
    expect(lock().targetNames).toEqual({ 'claude-code': 'bundle' });
  });

  it('refreshes independent copies for well-known --copy installs', async () => {
    let version = 'v1';
    const server = createServer((req, res) => {
      if (req.url === '/.well-known/agent-skills/index.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            skills: [{ name: 'alpha', description: 'alpha', files: ['SKILL.md'] }],
          })
        );
      } else if (req.url === '/.well-known/agent-skills/alpha/SKILL.md') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(`---\nname: alpha\ndescription: alpha\n---\n${version}\n`);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const installed = await runCliAsync(
        ['add', url, '--skill', 'alpha', '-a', 'claude-code', 'universal', '--copy', '-y'],
        project
      );
      expect(installed.exitCode, installed.stdout + installed.stderr).toBe(0);

      mkdirSync(join(project, '.continue'));
      version = 'v2';
      const updated = await runCliAsync(['update', '-p', '-y'], project);
      expect(updated.exitCode, updated.stdout + updated.stderr).toBe(0);

      expect(existsSync(join(project, '.continue', 'skills', 'alpha'))).toBe(false);
      expect(lstatSync(join(project, '.claude', 'skills', 'alpha')).isSymbolicLink()).toBe(false);
      expect(skillMd('.claude/skills/alpha')).toContain('v2');
      expect(skillMd('.agents/skills/alpha')).toContain('v2');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

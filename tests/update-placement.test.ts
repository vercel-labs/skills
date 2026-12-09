import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import { pathToFileURL } from 'url';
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

  it('refreshes a default-copy single-agent install without adding newly detected agents', () => {
    const installed = runCli(
      ['add', pathToFileURL(repo).href, '--skill', 'alpha', '-a', 'claude-code', '-y'],
      project
    );
    expect(installed.exitCode, installed.stderr).toBe(0);
    updateAfterNewAgent();

    expect(existsSync(join(project, '.agents', 'skills', 'alpha'))).toBe(false);
    expect(existsSync(join(project, '.continue', 'skills', 'alpha'))).toBe(false);
    expect(lstatSync(join(project, '.claude', 'skills', 'alpha')).isSymbolicLink()).toBe(false);
    expect(skillMd('.claude/skills/alpha')).toContain('v2');
  });

  it('refreshes a subagent-only Eve copy install without adding other agents', () => {
    mkdirSync(join(project, 'agent', 'subagents', 'research'), { recursive: true });
    writeFileSync(join(project, 'package.json'), JSON.stringify({ dependencies: { eve: '1' } }));
    const installed = runCli(
      [
        'add',
        pathToFileURL(repo).href,
        '--skill',
        'alpha',
        '-a',
        'eve',
        '--subagent',
        'research',
        '--copy',
        '-y',
      ],
      project
    );
    expect(installed.exitCode, installed.stderr).toBe(0);
    updateAfterNewAgent();

    expect(existsSync(join(project, '.agents', 'skills', 'alpha'))).toBe(false);
    expect(existsSync(join(project, '.claude', 'skills', 'alpha'))).toBe(false);
    expect(existsSync(join(project, '.continue', 'skills', 'alpha'))).toBe(false);
    expect(existsSync(join(project, 'agent', 'skills', 'alpha'))).toBe(false);
    expect(skillMd('agent/subagents/research/skills/alpha')).toContain('v2');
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

  it.each([
    { label: 'with SKILL.md', withSkillMd: true },
    { label: 'without SKILL.md', withSkillMd: false },
  ])(
    'ignores a symlinked undetected-agent parent pointing outside the project ($label)',
    ({ withSkillMd }) => {
      expect(add('--copy').exitCode).toBe(0);

      const outside = join(root, 'outside');
      const externalSkill = join(outside, 'alpha');
      mkdirSync(externalSkill, { recursive: true });
      writeFileSync(join(externalSkill, 'sentinel.txt'), 'keep me\n');
      if (withSkillMd) {
        writeFileSync(
          join(externalSkill, 'SKILL.md'),
          '---\nname: alpha\ndescription: external\n---\nexternal sentinel\n'
        );
      }
      mkdirSync(join(project, '.aider-desk'), { recursive: true });
      symlinkSync(outside, join(project, '.aider-desk', 'skills'), 'junction');

      publish('v2');
      const updated = runCli(['update', '-p', '-y'], project);
      expect(updated.exitCode, updated.stdout + updated.stderr).toBe(0);

      expect(skillMd('.claude/skills/alpha')).toContain('v2');
      expect(skillMd('.agents/skills/alpha')).toContain('v2');
      expect(readFileSync(join(externalSkill, 'sentinel.txt'), 'utf-8')).toBe('keep me\n');
      if (withSkillMd) {
        expect(readFileSync(join(externalSkill, 'SKILL.md'), 'utf-8')).toContain(
          'external sentinel'
        );
      } else {
        expect(existsSync(join(externalSkill, 'SKILL.md'))).toBe(false);
      }
    }
  );

  it('does not select an escaped symlinked agent copy even when no other copy exists', () => {
    const installed = runCli(
      ['add', pathToFileURL(repo).href, '--skill', 'alpha', '-a', 'claude-code', '--copy', '-y'],
      project
    );
    expect(installed.exitCode, installed.stderr).toBe(0);
    rmSync(join(project, '.claude', 'skills', 'alpha'), { recursive: true, force: true });

    const outside = join(root, 'outside');
    const externalSkill = join(outside, 'alpha');
    mkdirSync(externalSkill, { recursive: true });
    writeFileSync(join(externalSkill, 'sentinel.txt'), 'keep me\n');
    writeFileSync(
      join(externalSkill, 'SKILL.md'),
      '---\nname: alpha\ndescription: external\n---\nexternal sentinel\n'
    );
    mkdirSync(join(project, '.aider-desk'), { recursive: true });
    symlinkSync(outside, join(project, '.aider-desk', 'skills'), 'junction');

    publish('v2');
    const updated = runCli(['update', '-p', '-y'], project);
    expect(updated.exitCode, updated.stdout + updated.stderr).toBe(0);

    expect(readFileSync(join(externalSkill, 'sentinel.txt'), 'utf-8')).toBe('keep me\n');
    expect(readFileSync(join(externalSkill, 'SKILL.md'), 'utf-8')).toContain('external sentinel');
  });

  it('does not overwrite arbitrary non-skill files or directories in undetected agent paths', () => {
    expect(add('--copy').exitCode).toBe(0);

    const nonSkillDir = join(project, '.aider-desk', 'skills', 'alpha');
    mkdirSync(nonSkillDir, { recursive: true });
    writeFileSync(join(nonSkillDir, 'notes.txt'), 'not a skill\n');

    mkdirSync(join(project, '.goose', 'skills'), { recursive: true });
    const regularFile = join(project, '.goose', 'skills', 'alpha');
    writeFileSync(regularFile, 'plain file\n');

    publish('v2');
    const updated = runCli(['update', '-p', '-y'], project);
    expect(updated.exitCode, updated.stdout + updated.stderr).toBe(0);

    expect(skillMd('.claude/skills/alpha')).toContain('v2');
    expect(readFileSync(join(nonSkillDir, 'notes.txt'), 'utf-8')).toBe('not a skill\n');
    expect(existsSync(join(nonSkillDir, 'SKILL.md'))).toBe(false);
    expect(lstatSync(regularFile).isFile()).toBe(true);
    expect(readFileSync(regularFile, 'utf-8')).toBe('plain file\n');
  });

  it('does not follow a symlinked Eve skills parent outside the project', () => {
    expect(add().exitCode).toBe(0);

    const outside = join(root, 'outside-eve');
    const externalSkill = join(outside, 'alpha');
    mkdirSync(externalSkill, { recursive: true });
    writeFileSync(join(externalSkill, 'sentinel.txt'), 'keep eve dir\n');
    writeFileSync(
      join(externalSkill, 'SKILL.md'),
      '---\nname: alpha\ndescription: external\n---\nexternal eve dir\n'
    );
    writeFileSync(join(outside, 'alpha.md'), 'external eve flat\n');

    mkdirSync(join(project, 'agent'), { recursive: true });
    symlinkSync(outside, join(project, 'agent', 'skills'), 'junction');

    publish('v2');
    const updated = runCli(['update', '-p', '-y'], project);
    expect(updated.exitCode, updated.stdout + updated.stderr).toBe(0);

    expect(skillMd('.agents/skills/alpha')).toContain('v2');
    expect(readFileSync(join(externalSkill, 'sentinel.txt'), 'utf-8')).toBe('keep eve dir\n');
    expect(readFileSync(join(externalSkill, 'SKILL.md'), 'utf-8')).toContain('external eve dir');
    expect(readFileSync(join(outside, 'alpha.md'), 'utf-8')).toBe('external eve flat\n');
  });

  it('does not follow a symlinked canonical skills parent outside the project', () => {
    const installed = runCli(
      ['add', pathToFileURL(repo).href, '--skill', 'alpha', '-a', 'claude-code', '-y'],
      project
    );
    expect(installed.exitCode, installed.stderr).toBe(0);

    const outside = join(root, 'outside-canonical');
    const externalSkill = join(outside, 'alpha');
    mkdirSync(externalSkill, { recursive: true });
    writeFileSync(join(externalSkill, 'sentinel.txt'), 'keep canonical\n');
    writeFileSync(
      join(externalSkill, 'SKILL.md'),
      '---\nname: alpha\ndescription: external\n---\nexternal canonical\n'
    );
    mkdirSync(join(project, '.agents'), { recursive: true });
    symlinkSync(outside, join(project, '.agents', 'skills'), 'junction');

    publish('v2');
    const updated = runCli(['update', '-p', '-y'], project);
    expect(updated.exitCode, updated.stdout + updated.stderr).toBe(0);

    expect(skillMd('.claude/skills/alpha')).toContain('v2');
    expect(readFileSync(join(externalSkill, 'sentinel.txt'), 'utf-8')).toBe('keep canonical\n');
    expect(readFileSync(join(externalSkill, 'SKILL.md'), 'utf-8')).toContain('external canonical');
  });
});

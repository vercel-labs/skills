import { execFileSync } from 'child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as pipeline from '../src/commands/add/pipeline.ts';
import { runUpdate } from '../src/commands/update/update.ts';
import * as localLock from '../src/lock/local.ts';
import { computeSkillFolderHash } from '../src/skills/hash.ts';
import { createTestHomeEnvironment, runCli } from '../src/utils/test-utils.ts';

describe('update discovery for tracked Git sources', () => {
  let root: string;
  let repo: string;
  let project: string;
  let home: string;
  let url: string;
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd: repo,
      stdio: 'ignore',
    });
  function skill(name: string, metadata = '') {
    const dir = join(repo, 'skills', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${name}\n${metadata}---\n`
    );
  }
  const commit = (message: string) => {
    git('add', '.');
    git('commit', '-q', '-m', message);
  };
  const cli = (args: string[]) => runCli(args, project, { HOME: home });
  const projectLock = () =>
    JSON.parse(readFileSync(join(project, 'skills-lock.json'), 'utf8')).skills;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'skills-update-discover-'));
    repo = join(root, 'repo');
    project = join(root, 'project');
    home = join(root, 'home');
    mkdirSync(repo);
    mkdirSync(join(project, '.claude'), { recursive: true });
    mkdirSync(home);
    git('init', '-q');
    skill('alpha');
    commit('alpha');
    url = pathToFileURL(repo).href;
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('limits newly discovered skills to configured agents', () => {
    writeFileSync(join(project, 'skills.config.yaml'), 'agents:\n  include: [codex]\n');
    expect(cli(['add', url, '-a', 'codex', '-y']).exitCode).toBe(0);
    skill('beta');
    commit('beta');

    const result = cli(['update', '-p', '-y', '--discover']);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(projectLock().beta).toBeDefined();
    expect(readFileSync(join(project, '.agents/skills/beta/SKILL.md'), 'utf8')).toContain(
      'name: beta'
    );
    expect(() => lstatSync(join(project, '.claude', 'skills', 'beta'))).toThrow(
      expect.objectContaining({ code: 'ENOENT' })
    );
  });

  it.each(['project', 'global'] as const)(
    'reports newly discovered %s skills in update JSON',
    async (scope) => {
      const flag = scope === 'global' ? '-g' : '-p';
      expect(cli(['add', url, '--skill', 'alpha', '-a', 'codex', flag, '-y']).exitCode).toBe(0);
      const globalLockPath = join(home, '.local', 'state', 'skills', '.skill-lock.json');
      if (scope === 'global') {
        // Seed the tracked Git entry as in the other global discovery fixtures.
        mkdirSync(join(globalLockPath, '..'), { recursive: true });
        writeFileSync(
          globalLockPath,
          JSON.stringify({
            version: 3,
            skills: {
              alpha: {
                source: url,
                sourceUrl: url,
                sourceType: 'git',
                skillPath: 'skills/alpha/SKILL.md',
                skillFolderHash: await computeSkillFolderHash(join(repo, 'skills', 'alpha')),
                installedAt: '',
                updatedAt: '',
              },
            },
          })
        );
      }
      skill('beta');
      commit('beta');

      const result = cli(['update', flag, '-y', '--discover', '--json']);
      expect(result.exitCode, result.stderr).toBe(0);
      const locked =
        scope === 'global'
          ? JSON.parse(readFileSync(globalLockPath, 'utf8')).skills
          : projectLock();
      expect(locked.beta).toBeDefined();
      expect(JSON.parse(result.stdout)).toEqual([
        {
          name: 'alpha',
          scope,
          source: locked.alpha.source,
          status: 'up_to_date',
          hash: scope === 'global' ? locked.alpha.skillFolderHash : locked.alpha.computedHash,
        },
        {
          name: 'beta',
          scope,
          source: locked.beta.source,
          status: 'updated',
          hash: scope === 'global' ? locked.beta.skillFolderHash : locked.beta.computedHash,
        },
      ]);
    }
  );

  it.each(['install', 'lock'] as const)(
    'reports a discovered skill whose %s operation fails in update JSON',
    async (operation) => {
      expect(cli(['add', url, '--skill', 'alpha', '-a', 'codex', '-y']).exitCode).toBe(0);
      skill('beta');
      commit('beta');

      const originalCwd = process.cwd();
      const originalExitCode = process.exitCode;
      for (const [name, value] of Object.entries(createTestHomeEnvironment(home))) {
        vi.stubEnv(name, value);
      }
      process.chdir(project);
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        if (operation === 'install') {
          vi.spyOn(pipeline, 'installToTargets').mockResolvedValueOnce([
            {
              skill: 'beta',
              agent: 'codex',
              agentType: 'codex',
              success: false,
              path: '',
              mode: 'copy',
              error: 'disk full',
            },
          ]);
        } else {
          vi.spyOn(localLock, 'addSkillToLocalLock').mockRejectedValueOnce(new Error('disk full'));
        }
        await runUpdate(['-p', '-y', '--discover', '--json']);
        expect(process.exitCode).toBe(1);
        expect(projectLock().beta).toBeUndefined();
        expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toContainEqual({
          name: 'beta',
          scope: 'project',
          source: projectLock().alpha.source,
          status: 'failed',
          hash: null,
          error: expect.stringContaining('disk full'),
        });
      } finally {
        process.chdir(originalCwd);
        process.exitCode = originalExitCode;
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
      }
    }
  );

  it('restores and discovers for an allowed installed agent when the host is excluded', () => {
    mkdirSync(join(home, '.claude'));
    writeFileSync(join(project, 'skills.config.yaml'), 'agents:\n  include: [claude-code]\n');
    const env = { HOME: home, AI_AGENT: 'codex' };
    const added = runCli(['add', url, '-y'], project, env);
    expect(added.exitCode, added.stderr).toBe(0);
    rmSync(join(project, '.claude/skills/alpha'), { recursive: true });
    skill('beta');
    commit('beta');

    const result = runCli(['update', '-p', '-y', '--discover'], project, env);
    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    expect(Object.keys(projectLock()).sort()).toEqual(['alpha', 'beta']);
    for (const name of ['alpha', 'beta']) {
      expect(existsSync(join(project, '.claude/skills', name, 'SKILL.md'))).toBe(true);
      expect(existsSync(join(project, '.agents/skills', name))).toBe(false);
    }
  });

  it('keeps an untracked skill in another agent directory', () => {
    expect(cli(['add', url, '--skill', 'alpha', '-a', 'claude-code', '-y']).exitCode).toBe(0);
    const existing = join(project, '.trae', 'skills', 'beta');
    mkdirSync(existing, { recursive: true });
    writeFileSync(join(existing, 'SKILL.md'), 'my own skill');
    skill('beta');
    commit('beta');
    const result = cli(['update', '-p', '-y', '--discover']);
    expect(result.stderr).toContain('install path already exists');
    expect(readFileSync(join(existing, 'SKILL.md'), 'utf8')).toBe('my own skill');
    expect(projectLock().beta).toBeUndefined();
  });

  it('does not install through a project skills directory linked outside the project', () => {
    if (process.platform === 'win32') return;
    expect(cli(['add', url, '--skill', 'alpha', '-a', 'claude-code', '-y']).exitCode).toBe(0);
    const outside = join(root, 'outside');
    mkdirSync(outside);
    mkdirSync(join(project, '.agents'), { recursive: true });
    symlinkSync(outside, join(project, '.agents', 'skills'));
    skill('beta');
    commit('beta');

    const result = cli(['update', '-p', '-y', '--discover']);

    expect(result.stderr).toContain('outside the project');
    expect(existsSync(join(outside, 'beta'))).toBe(false);
    expect(projectLock().beta).toBeUndefined();
  });

  it('does not choose between duplicate upstream names', () => {
    expect(cli(['add', url, '--skill', 'alpha', '-a', 'claude-code', '-y']).exitCode).toBe(0);
    skill('beta');
    const duplicate = join(repo, 'elsewhere', 'other-beta');
    mkdirSync(duplicate, { recursive: true });
    writeFileSync(join(duplicate, 'SKILL.md'), '---\nname: beta\ndescription: different\n---\n');
    commit('duplicate beta');
    const result = cli(['update', '-p', '-y', '--discover']);
    expect(result.stderr).toContain('multiple discovered skills');
    expect(projectLock().beta).toBeUndefined();
  });

  it('installs only skills that regular add discovery would find', () => {
    expect(cli(['add', url, '--skill', 'alpha', '-a', 'claude-code', '-y']).exitCode).toBe(0);
    skill('beta');
    const automation = join(repo, '.automations', 'maintenance', 'repo-only');
    mkdirSync(automation, { recursive: true });
    writeFileSync(
      join(automation, 'SKILL.md'),
      '---\nname: repo-only\ndescription: Maintainer workflow\n---\n'
    );
    commit('Add a public skill and a maintainer workflow');

    const result = cli(['update', '-p', '-y', '--discover']);

    expect(result.exitCode).toBe(0);
    expect(Object.keys(projectLock()).sort()).toEqual(['alpha', 'beta']);
  });

  it('does not guess when tracked skills use different install modes', () => {
    skill('gamma');
    commit('gamma');
    expect(cli(['add', url, '--skill', 'alpha', 'gamma', '-a', 'claude-code', '-y']).exitCode).toBe(
      0
    );
    const lockPath = join(project, 'skills-lock.json');
    const locked = JSON.parse(readFileSync(lockPath, 'utf8'));
    locked.skills.gamma.installMode = 'copy';
    writeFileSync(lockPath, JSON.stringify(locked));
    skill('beta');
    commit('beta');

    const result = cli(['update', '-p', '-y', '--discover']);

    expect(result.stderr).toContain('different install placements');
    expect(projectLock().beta).toBeUndefined();
  });

  it('keeps check read-only even with --discover', () => {
    expect(cli(['add', url, '--skill', 'alpha', '-a', 'claude-code', '-y']).exitCode).toBe(0);
    const before = readFileSync(join(project, 'skills-lock.json'), 'utf8');
    skill('beta');
    commit('beta');
    expect(cli(['check', '-p', '-y', '--discover']).exitCode).toBe(0);
    expect(readFileSync(join(project, 'skills-lock.json'), 'utf8')).toBe(before);
    expect(existsSync(join(project, '.agents', 'skills', 'beta'))).toBe(false);
  });

  it('records Git tree hashes and plugin names for newly discovered global GitHub skills', () => {
    mkdirSync(join(home, '.claude'), { recursive: true });
    expect(cli(['add', url, '--skill', 'alpha', '-a', 'claude-code', '-g', '-y']).exitCode).toBe(0);
    const tree = (name: string) =>
      execFileSync('git', ['rev-parse', `HEAD:skills/${name}`], {
        cwd: repo,
        encoding: 'utf8',
      }).trim();
    const remote = 'https://github.com/example/repo.git';
    const lockPath = join(home, '.local', 'state', 'skills', '.skill-lock.json');
    mkdirSync(join(lockPath, '..'), { recursive: true });
    writeFileSync(
      lockPath,
      JSON.stringify({
        version: 3,
        skills: {
          alpha: {
            source: 'example/repo',
            sourceUrl: remote,
            sourceType: 'github',
            skillPath: 'skills/alpha/SKILL.md',
            skillFolderHash: tree('alpha'),
            installedAt: '',
            updatedAt: '',
          },
        },
      })
    );
    skill('beta');
    mkdirSync(join(repo, '.claude-plugin'));
    writeFileSync(
      join(repo, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'demo-plugin', skills: ['./skills/alpha', './skills/beta'] })
    );
    commit('plugin adds beta');
    const result = runCli(['update', '-g', '-y', '--discover'], project, {
      HOME: home,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${url}.insteadOf`,
      GIT_CONFIG_VALUE_0: remote,
    });

    expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
    const locked = JSON.parse(readFileSync(lockPath, 'utf8')).skills;
    expect(locked.beta).toMatchObject({
      source: 'example/repo',
      sourceType: 'github',
      skillPath: 'skills/beta/SKILL.md',
      skillFolderHash: tree('beta'),
      pluginName: 'demo-plugin',
    });
  });

  it('syncs global plugin groups from a clone and keeps groups the root manifest cannot explain', async () => {
    const plugin = (dir: string, name: string, skills: string[]) => {
      mkdirSync(join(repo, dir, '.claude-plugin'), { recursive: true });
      writeFileSync(
        join(repo, dir, '.claude-plugin', 'plugin.json'),
        JSON.stringify({ name, skills })
      );
    };
    skill('beta');
    skill('gamma');
    // `add` also groups a skill by a same-named copy, or by a nested manifest for a tree URL.
    skill('mirrored');
    cpSync(join(repo, 'skills', 'mirrored'), join(repo, 'other', 'copy'), { recursive: true });
    // A folder name alone does not make a copy.
    cpSync(join(repo, 'skills', 'beta'), join(repo, 'other', 'gamma'), { recursive: true });
    skill('nested');
    mkdirSync(join(repo, 'tools', 'skills'), { recursive: true });
    renameSync(join(repo, 'skills', 'nested'), join(repo, 'tools', 'skills', 'nested'));
    plugin('tools', 'tools', ['./skills/nested']);
    plugin('.', 'demo', ['./skills/alpha', './skills/beta', './other/copy', './other/gamma']);
    commit('plugins');

    const lockPath = join(home, '.local', 'state', 'skills', '.skill-lock.json');
    mkdirSync(join(lockPath, '..'), { recursive: true });
    const locked = async (skillDir: string, pluginName?: string) => {
      const source = join(repo, skillDir);
      cpSync(source, join(home, '.claude', 'skills', basename(skillDir)), { recursive: true });
      return {
        source: url,
        sourceUrl: url,
        sourceType: 'git',
        skillPath: `${skillDir}/SKILL.md`,
        skillFolderHash: await computeSkillFolderHash(source),
        pluginName,
        installedAt: '',
        updatedAt: '',
      };
    };
    writeFileSync(
      lockPath,
      JSON.stringify({
        version: 3,
        skills: {
          alpha: await locked('skills/alpha'),
          beta: await locked('skills/beta', 'old-name'),
          gamma: await locked('skills/gamma', 'demo'),
          mirrored: await locked('skills/mirrored', 'demo'),
          nested: await locked('tools/skills/nested', 'tools'),
        },
      })
    );

    const updatedGroups = () => {
      const result = cli(['update', '-g', '-y']);
      expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
      const skills: Record<string, { pluginName?: string }> = JSON.parse(
        readFileSync(lockPath, 'utf8')
      ).skills;
      return Object.fromEntries(
        Object.entries(skills).map(([name, { pluginName }]) => [name, pluginName])
      );
    };
    const synced = {
      alpha: 'demo',
      beta: 'demo',
      gamma: undefined,
      mirrored: 'demo',
      nested: 'tools',
    };
    expect(updatedGroups()).toEqual(synced);

    writeFileSync(join(repo, '.claude-plugin', 'plugin.json'), '{ "name": "demo", }');
    commit('broken manifest');
    expect(updatedGroups()).toEqual(synced);
  });

  it('keeps different global source URLs separate even if their normalized names match', async () => {
    mkdirSync(join(home, '.claude'), { recursive: true });
    expect(cli(['add', url, '--skill', 'alpha', '-a', 'claude-code', '-g', '-y']).exitCode).toBe(0);
    const other = join(root, 'other');
    execFileSync('git', ['clone', '-q', repo, other]);
    const otherDir = join(other, 'skills', 'gamma');
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(join(otherDir, 'SKILL.md'), '---\nname: gamma\ndescription: gamma\n---\n');
    execFileSync('git', ['-C', other, 'add', '.']);
    execFileSync('git', [
      '-C',
      other,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '-qm',
      'gamma',
    ]);
    cpSync(otherDir, join(home, '.claude', 'skills', 'gamma'), { recursive: true });
    const otherUrl = pathToFileURL(other).href;
    const lockPath = join(home, '.local', 'state', 'skills', '.skill-lock.json');
    mkdirSync(join(lockPath, '..'), { recursive: true });
    const entry = { source: 'same/name', sourceType: 'git', installedAt: '', updatedAt: '' };
    writeFileSync(
      lockPath,
      JSON.stringify({
        version: 3,
        skills: {
          alpha: {
            ...entry,
            sourceUrl: url,
            skillPath: 'skills/alpha/SKILL.md',
            skillFolderHash: await computeSkillFolderHash(join(repo, 'skills', 'alpha')),
          },
          gamma: {
            ...entry,
            sourceUrl: otherUrl,
            skillPath: 'skills/gamma/SKILL.md',
            skillFolderHash: await computeSkillFolderHash(otherDir),
          },
        },
      })
    );
    skill('beta');
    commit('beta');

    const result = cli(['update', '-g', '-y', '--discover']);

    expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
    const locked = JSON.parse(readFileSync(lockPath, 'utf8')).skills;
    expect(locked.beta).toMatchObject({ sourceUrl: url, skillPath: 'skills/beta/SKILL.md' });
    expect(locked.gamma.sourceUrl).toBe(otherUrl);
  });
});

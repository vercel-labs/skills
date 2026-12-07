import { afterEach, describe, it, expect, beforeEach } from 'vitest';
import { execFileSync } from 'child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { runCli } from '../src/utils/test-utils.ts';

describe('project update reads locked skill paths', () => {
  let root: string;
  let repo: string;
  let project: string;
  let repoUrl: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'skills-update-locked-paths-'));
    repo = join(root, 'repo');
    project = join(root, 'project');
    mkdirSync(join(repo, 'skills', 'alpha'), { recursive: true });
    mkdirSync(join(repo, 'broken'), { recursive: true });
    writeFileSync(
      join(repo, 'skills', 'alpha', 'SKILL.md'),
      '---\nname: alpha\ndescription: alpha\n---\n# alpha\n'
    );
    writeFileSync(
      join(repo, 'broken', 'SKILL.md'),
      '---\nname: broken\ndescription: Broken: this YAML is invalid\n---\n# broken\n'
    );
    commitRepo('skills');
    repoUrl = pathToFileURL(repo).href;
    mkdirSync(join(project, '.claude'), { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const add = () =>
    runCli(['add', repoUrl, '--skill', 'alpha', '-a', 'claude-code', '-y'], project);
  const update = () => runCli(['update', '-p', '-y'], project);
  const lock = () =>
    JSON.parse(readFileSync(join(project, 'skills-lock.json'), 'utf-8')) as {
      skills: Record<string, { skillPath: string }>;
    };

  function commitRepo(message: string): void {
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
        cwd: repo,
        stdio: 'ignore',
      });
    if (!existsSync(join(repo, '.git'))) git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', message);
  }

  it('does not warn about a broken SKILL.md outside the lock', () => {
    expect(add().exitCode).toBe(0);

    const result = update();

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('All project skills are up to date');
    expect(`${result.stdout}\n${result.stderr}`).not.toContain('YAML parse error');
  });

  it('still updates the skill recorded in the lock', () => {
    expect(add().exitCode).toBe(0);
    writeFileSync(
      join(repo, 'skills', 'alpha', 'SKILL.md'),
      '---\nname: alpha\ndescription: alpha\n---\n# alpha updated\n'
    );
    commitRepo('update alpha');

    const result = update();

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Updated alpha');
    expect(
      readFileSync(join(project, '.agents', 'skills', 'alpha', 'SKILL.md'), 'utf-8')
    ).toContain('# alpha updated');
  });

  it('falls back to discovery when a locked skill path is missing', () => {
    expect(add().exitCode).toBe(0);
    renameSync(join(repo, 'skills', 'alpha'), join(repo, 'skills', 'renamed'));
    commitRepo('move alpha');

    const result = update();

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Updated alpha');
    expect(lock().skills.alpha?.skillPath).toBe('skills/renamed/SKILL.md');
    expect(`${result.stdout}\n${result.stderr}`).not.toContain('failed to read file');
  });

  it('falls back to discovery when a locked skill no longer parses', () => {
    expect(add().exitCode).toBe(0);
    writeFileSync(
      join(repo, 'skills', 'alpha', 'SKILL.md'),
      '---\nname: alpha\ndescription: Alpha: now invalid\n---\n# alpha\n'
    );
    mkdirSync(join(repo, 'moved', 'alpha'), { recursive: true });
    writeFileSync(
      join(repo, 'moved', 'alpha', 'SKILL.md'),
      '---\nname: alpha\ndescription: alpha\n---\n# alpha moved\n'
    );
    commitRepo('break alpha, add copy');

    const result = update();

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Updated alpha');
    expect(lock().skills.alpha?.skillPath).toBe('moved/alpha/SKILL.md');
  });

  it('reports a locked skill that is gone upstream', () => {
    expect(add().exitCode).toBe(0);
    rmSync(join(repo, 'skills'), { recursive: true });
    commitRepo('remove alpha');

    const result = update();

    expect(result.stdout).toContain('appear to have been deleted upstream');
    expect(result.stdout).toContain('npx skills update -p --prune');
    expect(result.stdout).not.toContain('Updated alpha');
    expect(lock().skills.alpha?.skillPath).toBe('skills/alpha/SKILL.md');
  });

  it('prunes an unchanged deleted skill only when --prune is requested', () => {
    expect(add().exitCode).toBe(0);
    rmSync(join(repo, 'skills'), { recursive: true });
    commitRepo('remove alpha');

    const result = runCli(['update', '-p', '-y', '--prune'], project);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain('npx skills update -p --prune');
    expect(existsSync(join(project, '.claude', 'skills', 'alpha'))).toBe(false);
    expect(existsSync(join(project, '.agents', 'skills', 'alpha'))).toBe(false);
    expect(lock().skills.alpha).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'keeps the lock and canonical copy when an agent path cannot be removed',
    () => {
      const installed = runCli(
        ['add', repoUrl, '--skill', 'alpha', '-a', 'claude-code', 'codex', '-y'],
        project
      );
      expect(installed.exitCode).toBe(0);
      expect(existsSync(join(project, '.agents', 'skills', 'alpha', 'SKILL.md'))).toBe(true);
      rmSync(join(repo, 'skills'), { recursive: true });
      commitRepo('remove alpha');
      const agentDir = join(project, '.claude', 'skills');
      chmodSync(agentDir, 0o555);
      try {
        const result = runCli(['update', '-p', '-y', '--prune'], project);
        expect(result.exitCode).toBe(1);
        expect(result.stdout + result.stderr).toContain('Failed to remove');
        expect(existsSync(join(project, '.agents', 'skills', 'alpha', 'SKILL.md'))).toBe(true);
        expect(lock().skills.alpha).toBeDefined();
      } finally {
        chmodSync(agentDir, 0o755);
      }

      expect(runCli(['update', '-p', '-y', '--prune'], project).exitCode).toBe(0);
      expect(existsSync(join(agentDir, 'alpha'))).toBe(false);
      expect(lock().skills.alpha).toBeUndefined();
    }
  );

  it.skipIf(process.platform === 'win32')('keeps a skill with changed file mode bits', () => {
    expect(add().exitCode).toBe(0);
    const installed = join(project, '.claude', 'skills', 'alpha', 'SKILL.md');
    chmodSync(installed, 0o1644);
    rmSync(join(repo, 'skills'), { recursive: true });
    commitRepo('remove alpha');

    const result = runCli(['update', '-p', '-y', '--prune'], project);
    expect(result.stderr).toContain('local changes');
    expect(existsSync(installed)).toBe(true);
    expect(lock().skills.alpha).toBeDefined();
  });

  it('keeps a tracked skill when the current Git submodule cannot be checked out', () => {
    const pack = join(root, 'pack');
    mkdirSync(pack);
    writeFileSync(join(pack, 'SKILL.md'), '---\nname: team-skill\ndescription: Team skill\n---\n');
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd });
    git(pack, 'init', '-q');
    git(pack, 'add', '.');
    git(pack, 'commit', '-qm', 'Add team skill');
    git(
      repo,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '-q',
      pathToFileURL(pack).href,
      'skills/team'
    );
    commitRepo('Add team pack');
    const env = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'protocol.file.allow',
      GIT_CONFIG_VALUE_0: 'always',
    };
    const installed = runCli(
      ['add', repoUrl, '--skill', 'team-skill', '-a', 'claude-code', '-y'],
      project,
      env
    );
    expect(installed.exitCode, installed.stderr).toBe(0);
    expect(lock().skills['team-skill']?.skillPath).toBe('skills/team/SKILL.md');

    git(
      repo,
      'config',
      '-f',
      '.gitmodules',
      'submodule.skills/team.url',
      pathToFileURL(join(root, 'unavailable-pack')).href
    );
    commitRepo('Change team pack URL');
    const result = runCli(['update', '-p', '-y', '--prune'], project, env);

    expect(result.stderr).toContain('current source path cannot be verified as deleted');
    expect(existsSync(join(project, '.claude', 'skills', 'team-skill', 'SKILL.md'))).toBe(true);
    expect(lock().skills['team-skill']).toBeDefined();
  });

  it('preserves locally modified skills and their lock entries during --prune', () => {
    expect(add().exitCode).toBe(0);
    const installed = join(project, '.claude', 'skills', 'alpha');
    writeFileSync(join(installed, 'local-note.md'), 'important local change');
    rmSync(join(repo, 'skills'), { recursive: true });
    commitRepo('remove alpha');

    const result = runCli(['update', '-p', '-y', '--prune'], project);

    expect(result.stderr).toContain('local changes');
    expect(existsSync(join(installed, 'local-note.md'))).toBe(true);
    expect(lock().skills.alpha?.skillPath).toBe('skills/alpha/SKILL.md');
  });

  it.each(['metadata.json', '.git/config', '__pycache__/saved.py'])(
    'keeps content ignored by the lock hash: %s',
    (file) => {
      expect(add().exitCode).toBe(0);
      const installed = join(project, '.claude', 'skills', 'alpha');
      const saved = join(installed, file);
      mkdirSync(join(saved, '..'), { recursive: true });
      writeFileSync(saved, 'local data');
      rmSync(join(repo, 'skills'), { recursive: true });
      commitRepo('remove alpha');

      const result = runCli(['update', '-p', '-y', '--prune'], project);

      expect(result.stderr).toContain('cannot prune');
      expect(readFileSync(saved, 'utf8')).toBe('local data');
      expect(lock().skills.alpha).toBeDefined();
    }
  );

  it('keeps a change to line endings even though the lock hash normalizes them', () => {
    expect(add().exitCode).toBe(0);
    const installed = join(project, '.claude', 'skills', 'alpha', 'SKILL.md');
    writeFileSync(installed, readFileSync(installed, 'utf8').replaceAll('\n', '\r\n'));
    rmSync(join(repo, 'skills'), { recursive: true });
    commitRepo('remove alpha');

    const result = runCli(['update', '-p', '-y', '--prune'], project);

    expect(result.stderr).toContain('cannot prune');
    expect(readFileSync(installed, 'utf8')).toContain('\r\n');
    expect(lock().skills.alpha).toBeDefined();
  });

  it('keeps all copies if another agent has a locally modified copy', () => {
    expect(add().exitCode).toBe(0);
    const canonical = join(project, '.claude', 'skills', 'alpha');
    const other = join(project, '.windsurf', 'skills', 'alpha');
    mkdirSync(join(other, '..'), { recursive: true });
    cpSync(canonical, other, { recursive: true });
    writeFileSync(join(other, 'notes.md'), 'keep');
    rmSync(join(repo, 'skills'), { recursive: true });
    commitRepo('remove alpha');

    const result = runCli(['update', '-p', '-y', '--prune'], project);

    expect(result.stderr).toContain('cannot prune');
    expect(existsSync(join(canonical, 'SKILL.md'))).toBe(true);
    expect(readFileSync(join(other, 'notes.md'), 'utf8')).toBe('keep');
    expect(lock().skills.alpha).toBeDefined();
  });

  it('keeps a skill containing a symlink', () => {
    if (process.platform === 'win32') return;
    expect(add().exitCode).toBe(0);
    const installed = join(project, '.claude', 'skills', 'alpha');
    symlinkSync('SKILL.md', join(installed, 'link'));
    rmSync(join(repo, 'skills'), { recursive: true });
    commitRepo('remove alpha');

    const result = runCli(['update', '-p', '-y', '--prune'], project);

    expect(result.stderr).toContain('cannot prune');
    expect(existsSync(join(installed, 'link'))).toBe(true);
    expect(lock().skills.alpha).toBeDefined();
  });

  it('keeps an install path whose parent resolves outside the project', () => {
    if (process.platform === 'win32') return;
    expect(add().exitCode).toBe(0);
    const outside = join(root, 'outside');
    mkdirSync(outside);
    cpSync(join(project, '.claude', 'skills', 'alpha'), join(outside, 'alpha'), {
      recursive: true,
    });
    mkdirSync(join(project, '.windsurf'), { recursive: true });
    symlinkSync(outside, join(project, '.windsurf', 'skills'));
    rmSync(join(repo, 'skills'), { recursive: true });
    commitRepo('remove alpha');

    const result = runCli(['update', '-p', '-y', '--prune'], project);

    expect(result.stderr).toContain('outside the project');
    expect(existsSync(join(outside, 'alpha', 'SKILL.md'))).toBe(true);
    expect(lock().skills.alpha).toBeDefined();
  });

  it('keeps a project install that shares a path with global skills', () => {
    const home = { HOME: project };
    expect(
      runCli(['add', repoUrl, '--skill', 'alpha', '-a', 'claude-code', '-y'], project, home)
        .exitCode
    ).toBe(0);
    rmSync(join(repo, 'skills'), { recursive: true });
    commitRepo('remove alpha');

    const result = runCli(['update', '-p', '-y', '--prune'], project, home);

    expect(result.stderr).toContain('shared with global skills');
    expect(existsSync(join(project, '.claude', 'skills', 'alpha', 'SKILL.md'))).toBe(true);
    expect(lock().skills.alpha).toBeDefined();
  });

  it('keeps a project install linked from a global agent directory', () => {
    if (process.platform === 'win32') return;
    const homePath = join(root, 'home');
    mkdirSync(join(homePath, '.claude', 'skills'), { recursive: true });
    const env = { HOME: homePath };
    expect(
      runCli(['add', repoUrl, '--skill', 'alpha', '-a', 'claude-code', '-y'], project, env).exitCode
    ).toBe(0);
    const installed = join(project, '.claude', 'skills', 'alpha');
    symlinkSync(installed, join(homePath, '.claude', 'skills', 'alpha'));
    rmSync(join(repo, 'skills'), { recursive: true });
    commitRepo('remove alpha');

    const result = runCli(['update', '-p', '-y', '--prune'], project, env);

    expect(result.stderr).toContain('shared with global skills');
    expect(existsSync(join(installed, 'SKILL.md'))).toBe(true);
    expect(lock().skills.alpha).toBeDefined();
  });

  it('keeps a project install when a global link cannot be resolved', () => {
    if (process.platform === 'win32') return;
    const homePath = join(root, 'home');
    mkdirSync(join(homePath, '.claude', 'skills'), { recursive: true });
    const env = { HOME: homePath };
    expect(
      runCli(['add', repoUrl, '--skill', 'alpha', '-a', 'claude-code', '-y'], project, env).exitCode
    ).toBe(0);
    symlinkSync(join(root, 'missing'), join(homePath, '.claude', 'skills', 'alpha'));
    rmSync(join(repo, 'skills'), { recursive: true });
    commitRepo('remove alpha');

    const result = runCli(['update', '-p', '-y', '--prune'], project, env);

    expect(result.stderr).toContain('global install path cannot be resolved');
    expect(existsSync(join(project, '.claude', 'skills', 'alpha', 'SKILL.md'))).toBe(true);
    expect(lock().skills.alpha).toBeDefined();
  });

  it('keeps a deleted skill when the original commit is unavailable', () => {
    expect(add().exitCode).toBe(0);
    const path = join(project, 'skills-lock.json');
    const contents = JSON.parse(readFileSync(path, 'utf8'));
    delete contents.skills.alpha.commit;
    writeFileSync(path, JSON.stringify(contents));
    rmSync(join(repo, 'skills'), { recursive: true });
    commitRepo('remove alpha');

    const result = runCli(['update', '-p', '-y', '--prune'], project);

    expect(result.stderr).toContain('commit is unavailable');
    expect(existsSync(join(project, '.claude', 'skills', 'alpha', 'SKILL.md'))).toBe(true);
    expect(lock().skills.alpha).toBeDefined();
  });

  it('keeps the files when two lock keys resolve to the same install name', () => {
    expect(add().exitCode).toBe(0);
    const path = join(project, 'skills-lock.json');
    const contents = JSON.parse(readFileSync(path, 'utf8'));
    contents.skills.Alpha = {
      source: './backup',
      sourceType: 'local',
      computedHash: contents.skills.alpha.computedHash,
    };
    writeFileSync(path, JSON.stringify(contents));
    rmSync(join(repo, 'skills'), { recursive: true });
    commitRepo('remove alpha');

    const result = runCli(['update', '-p', '-y', '--prune'], project);

    expect(result.stderr).toContain('another lock entry uses the same install name');
    expect(existsSync(join(project, '.claude', 'skills', 'alpha', 'SKILL.md'))).toBe(true);
    expect(Object.keys(lock().skills).sort()).toEqual(['Alpha', 'alpha']);
  });

  it('does not delete anything for check --prune', () => {
    expect(add().exitCode).toBe(0);
    rmSync(join(repo, 'skills'), { recursive: true });
    commitRepo('remove alpha');

    const result = runCli(['check', '-p', '-y', '--prune'], project);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('appear to have been deleted upstream');
    expect(existsSync(join(project, '.claude', 'skills', 'alpha', 'SKILL.md'))).toBe(true);
    expect(lock().skills.alpha).toBeDefined();
  });

  it('does not mistake an invalid upstream SKILL.md for deletion', () => {
    expect(add().exitCode).toBe(0);
    writeFileSync(join(repo, 'skills', 'alpha', 'SKILL.md'), '---\ninvalid: [\n---\n');
    commitRepo('break alpha');

    const result = runCli(['update', '-p', '-y', '--prune'], project);

    expect(result.stderr).toContain('cannot prune');
    expect(existsSync(join(project, '.claude', 'skills', 'alpha', 'SKILL.md'))).toBe(true);
    expect(lock().skills.alpha).toBeDefined();
  });

  it('does not prune other skills from the same source when updating one name', () => {
    mkdirSync(join(repo, 'skills', 'beta'), { recursive: true });
    writeFileSync(
      join(repo, 'skills', 'beta', 'SKILL.md'),
      '---\nname: beta\ndescription: beta\n---\n'
    );
    commitRepo('add beta');
    const installed = runCli(
      ['add', repoUrl, '--skill', 'alpha', 'beta', '-a', 'claude-code', '-y'],
      project
    );
    expect(installed.exitCode).toBe(0);
    rmSync(join(repo, 'skills'), { recursive: true });
    commitRepo('remove alpha and beta');

    runCli(['update', 'alpha', '-p', '-y', '--prune'], project);

    expect(lock().skills.alpha).toBeUndefined();
    expect(lock().skills.beta).toBeDefined();
    expect(existsSync(join(project, '.claude', 'skills', 'beta', 'SKILL.md'))).toBe(true);
  });

  it.each([
    ['skill directory', 'skills/alpha', (priv: string) => priv],
    ['SKILL.md', 'skills/alpha/SKILL.md', (priv: string) => join(priv, 'SKILL.md')],
  ])('does not follow a locked %s symlink outside the clone', (_, linkPath, target) => {
    if (process.platform === 'win32') return;
    expect(add().exitCode).toBe(0);
    const priv = join(root, 'private');
    mkdirSync(priv, { recursive: true });
    writeFileSync(join(priv, 'SKILL.md'), '---\nname: private\ndescription: p\n---\n# private\n');
    writeFileSync(join(priv, 'secret.txt'), 'secret');
    rmSync(join(repo, linkPath), { recursive: true });
    symlinkSync(target(priv), join(repo, linkPath));
    commitRepo('redirect alpha');

    update();

    const leaked = readdirSync(project, { recursive: true, withFileTypes: true }).filter(
      (entry) =>
        entry.isFile() &&
        /secret|# private/.test(readFileSync(join(entry.parentPath, entry.name), 'utf-8'))
    );
    expect(leaked.map((entry) => join(entry.parentPath, entry.name))).toEqual([]);
    expect(
      readFileSync(join(project, '.claude', 'skills', 'alpha', 'SKILL.md'), 'utf-8')
    ).toContain('# alpha');
  });

  it('does not update from a SKILL.md linked outside the clone', () => {
    if (process.platform === 'win32') return;
    expect(add().exitCode).toBe(0);
    const priv = join(root, 'private');
    mkdirSync(priv, { recursive: true });
    writeFileSync(join(priv, 'SKILL.md'), '---\nname: private\ndescription: p\n---\n# private\n');
    rmSync(join(repo, 'skills', 'alpha', 'SKILL.md'));
    symlinkSync(join(priv, 'SKILL.md'), join(repo, 'skills', 'alpha', 'SKILL.md'));
    commitRepo('link alpha to a host file');

    const result = update();

    // Full discovery must not pick the linked file up either: its local name
    // and metadata would reach the update and the security audit request.
    expect(result.stdout).not.toContain('Updated alpha');
    expect(`${result.stdout}\n${result.stderr}`).not.toContain('private');
    expect(lock().skills.alpha?.skillPath).toBe('skills/alpha/SKILL.md');
  });

  it('updates a generic Git skill from its locked path despite a same-name mirror', () => {
    // A committed mirror, as when a repo deploys its own skills into .claude/skills (#2594).
    mkdirSync(join(repo, '.claude', 'skills', 'alpha'), { recursive: true });
    writeFileSync(
      join(repo, '.claude', 'skills', 'alpha', 'SKILL.md'),
      '---\nname: alpha\ndescription: alpha\n---\n# alpha mirror\n'
    );
    commitRepo('mirror');
    const bare = join(root, 'repo.git');
    execFileSync('git', ['clone', '-q', '--bare', repo, bare], { stdio: 'ignore' });
    const gitUrl = pathToFileURL(bare).href;
    expect(
      runCli(['add', gitUrl, '--skill', 'alpha', '-a', 'claude-code', '-y'], project).exitCode
    ).toBe(0);
    expect(lock().skills.alpha!.skillPath).toBe('skills/alpha/SKILL.md');

    writeFileSync(
      join(repo, 'skills', 'alpha', 'SKILL.md'),
      '---\nname: alpha\ndescription: alpha\n---\n# alpha updated\n'
    );
    commitRepo('update alpha');
    execFileSync('git', ['push', '-q', bare, 'HEAD'], { cwd: repo, stdio: 'ignore' });

    const result = update();
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.exitCode).toBe(0);
    expect(output).not.toContain('Multiple current paths match');
    expect(output).not.toContain('YAML parse error');
    expect(result.stdout).toContain('Updated alpha');
    expect(
      readFileSync(join(project, '.agents', 'skills', 'alpha', 'SKILL.md'), 'utf-8')
    ).toContain('# alpha updated');
  });
});

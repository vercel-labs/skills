import { execFileSync, spawnSync } from 'child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { shellQuote } from '../src/commands/update/source.ts';
import { computeSkillFileHash } from '../src/lock/local.ts';
import {
  createCliTestEnvironment,
  createTestHomeEnvironment,
  runCli,
} from '../src/utils/test-utils.ts';

describe('project update reads locked skill paths', () => {
  let root: string;
  let repo: string;
  let project: string;
  let repoUrl: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'skills-update-locked-paths-')));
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

  it('keeps an install path whose parent resolves outside the project', () => {
    if (process.platform === 'win32') return;
    expect(add().exitCode).toBe(0);
    const outside = join(root, 'outside');
    mkdirSync(outside);
    cpSync(join(project, '.claude', 'skills', 'alpha'), join(outside, 'alpha'), {
      recursive: true,
    });
    mkdirSync(join(project, '.trae'), { recursive: true });
    symlinkSync(outside, join(project, '.trae', 'skills'));
    rmSync(join(repo, 'skills'), { recursive: true });
    commitRepo('remove alpha');

    const result = runCli(['update', '-p', '-y', '--prune'], project);

    expect(result.stderr).toContain('outside the project');
    expect(existsSync(join(outside, 'alpha', 'SKILL.md'))).toBe(true);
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

  it('does not report an unselected sibling from the same source when updating one name', () => {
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
    writeFileSync(
      join(repo, 'skills', 'alpha', 'SKILL.md'),
      '---\nname: alpha\ndescription: alpha\n---\n# alpha v2\n'
    );
    rmSync(join(repo, 'skills', 'beta'), { recursive: true });
    commitRepo('update alpha and remove beta');

    const result = runCli(['update', 'alpha', '-p', '-y'], project);
    const output = result.stdout + result.stderr;

    expect(result.exitCode, output).toBe(0);
    expect(output).not.toContain('beta');
    expect(output).not.toContain('appear to have been deleted upstream');
    expect(lock().skills.beta).toBeDefined();
    expect(lock().skills.alpha).toBeDefined();
    expect(existsSync(join(project, '.claude', 'skills', 'beta', 'SKILL.md'))).toBe(true);
    expect(
      readFileSync(join(project, '.claude', 'skills', 'alpha', 'SKILL.md'), 'utf-8')
    ).toContain('# alpha v2');
  });

  it('does not report an unselected sibling as deleted in check output or JSON', () => {
    mkdirSync(join(repo, 'skills', 'beta'), { recursive: true });
    writeFileSync(
      join(repo, 'skills', 'beta', 'SKILL.md'),
      '---\nname: beta\ndescription: beta\n---\n'
    );
    commitRepo('add beta');
    expect(
      runCli(['add', repoUrl, '--skill', 'alpha', 'beta', '-a', 'claude-code', '-y'], project)
        .exitCode
    ).toBe(0);
    rmSync(join(repo, 'skills', 'beta'), { recursive: true });
    commitRepo('remove beta');
    const lockPath = join(project, 'skills-lock.json');
    const before = readFileSync(lockPath);

    const jsonResult = runCli(['check', 'alpha', '-p', '--json'], project);
    expect(jsonResult.exitCode, jsonResult.stderr).toBe(0);
    const entries = JSON.parse(jsonResult.stdout) as Array<Record<string, unknown>>;
    expect(entries.some((entry) => entry.name === 'beta')).toBe(false);
    expect(entries.some((entry) => entry.reason === 'Deleted upstream')).toBe(false);

    const textResult = runCli(['check', 'alpha', '-p'], project);
    const output = textResult.stdout + textResult.stderr;
    expect(textResult.exitCode, output).toBe(0);
    expect(output).not.toContain('beta');
    expect(output).not.toContain('appear to have been deleted upstream');

    expect(readFileSync(lockPath)).toEqual(before);
    expect(existsSync(join(project, '.claude', 'skills', 'beta', 'SKILL.md'))).toBe(true);
  });

  it('still prunes all deleted skills from the same source when no name is selected', () => {
    mkdirSync(join(repo, 'skills', 'beta'), { recursive: true });
    writeFileSync(
      join(repo, 'skills', 'beta', 'SKILL.md'),
      '---\nname: beta\ndescription: beta\n---\n'
    );
    commitRepo('add beta');
    expect(
      runCli(['add', repoUrl, '--skill', 'alpha', 'beta', '-a', 'claude-code', '-y'], project)
        .exitCode
    ).toBe(0);
    rmSync(join(repo, 'skills'), { recursive: true });
    commitRepo('remove alpha and beta');

    const result = runCli(['update', '-p', '-y', '--prune'], project);

    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    expect(lock().skills.alpha).toBeUndefined();
    expect(lock().skills.beta).toBeUndefined();
    expect(existsSync(join(project, '.claude', 'skills', 'alpha'))).toBe(false);
    expect(existsSync(join(project, '.claude', 'skills', 'beta'))).toBe(false);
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

  it.each([['skill directory', 'skills/alpha', (priv: string) => priv]])(
    'does not follow a locked %s symlink outside the clone',
    (_, linkPath, target) => {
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
    }
  );

  it('checks and updates an explicitly installed internal skill at its locked path', () => {
    const skillPath = 'skills/alpha/SKILL.md';
    const installed = join(project, '.agents', skillPath);
    const v1 = '---\nname: alpha\ndescription: alpha\nmetadata: {internal: true}\n---\nv1\n';
    writeFileSync(join(repo, '.gitattributes'), `${skillPath} text eol=lf\n`);
    writeFileSync(join(repo, skillPath), v1);
    commitRepo('make alpha internal');
    expect(runCli(['add', repoUrl, '-s', 'alpha', '-a', 'universal', '-y'], project).exitCode).toBe(
      0
    );
    expect(readFileSync(installed, 'utf-8')).toBe(v1);
    const before = lock();
    expect(before.skills.alpha?.skillPath).toBe(skillPath);

    const v2 = v1.replace('v1', 'v2');
    writeFileSync(join(repo, skillPath), v2);
    commitRepo('update alpha body');
    const check = runCli(['check', '-p'], project);
    expect(check.exitCode, check.stdout).toBe(1);
    expect(check.stdout).toContain('alpha has an update');
    expect(readFileSync(installed, 'utf-8')).toBe(v1);
    expect(lock()).toEqual(before);

    expect(update().exitCode).toBe(0);
    expect(readFileSync(installed, 'utf-8')).toBe(v2);
    expect(lock().skills.alpha?.skillPath).toBe(skillPath);
    const recheck = runCli(['check', '-p'], project);
    expect(recheck.exitCode).toBe(0);
    expect(recheck.stdout).toContain('All project skills are up to date');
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
      readFileSync(join(project, '.claude', 'skills', 'alpha', 'SKILL.md'), 'utf-8')
    ).toContain('# alpha updated');
  });

  it('reports one JSON entry per checked skill without changing the lock or installed skill', () => {
    expect(add().exitCode).toBe(0);
    const installed = join(project, '.claude', 'skills', 'alpha', 'SKILL.md');
    const original = readFileSync(installed, 'utf8');
    const lockPath = join(project, 'skills-lock.json');
    const before = readFileSync(lockPath);
    const lockedAlpha = JSON.parse(before.toString()).skills.alpha;
    const base = {
      name: 'alpha',
      scope: 'project',
      source: lockedAlpha.source,
      hash: lockedAlpha.computedHash,
    };
    const cli = process.env.SKILLS_TEST_CLI_PATH ?? join(import.meta.dirname, '../src/cli.ts');
    const check = (
      expectedExitCode: number,
      expectedEntry: Record<string, unknown>
    ): Record<string, unknown> => {
      const content = readFileSync(installed);
      // runCli strips ANSI, so parse the raw stream a script would receive.
      const result = spawnSync(
        process.execPath,
        [cli, 'check', '-p', 'alpha', '--source', repoUrl, '--json'],
        {
          cwd: project,
          encoding: 'utf8',
          env: createCliTestEnvironment({ ...createTestHomeEnvironment(root), FORCE_COLOR: '1' }),
        }
      );
      expect(result.status, result.stderr).toBe(expectedExitCode);
      const entries = JSON.parse(result.stdout);
      expect(entries).toEqual([{ ...base, ...expectedEntry }]);
      expect(readFileSync(lockPath)).toEqual(before);
      expect(readFileSync(installed)).toEqual(content);
      return entries[0];
    };

    check(0, { status: 'up_to_date' });
    writeFileSync(installed, original + 'edited\n');
    check(1, { status: 'modified', modified: true });
    writeFileSync(join(repo, 'skills', 'alpha', 'SKILL.md'), original + 'upstream\n');
    commitRepo('change alpha');
    const combined = check(1, {
      status: 'outdated',
      latestHash: expect.any(String),
      modified: true,
    });
    expect(combined.latestHash).not.toBe(base.hash);
    writeFileSync(installed, original);
    check(1, { status: 'outdated', latestHash: combined.latestHash });
  });

  it('prunes a deleted root-level skill installed with skill-file hash scope', async () => {
    const rootRepo = join(root, 'root-repo');
    mkdirSync(rootRepo, { recursive: true });
    writeFileSync(
      join(rootRepo, 'SKILL.md'),
      '---\nname: root-skill\ndescription: Root skill\n---\n# root\n'
    );
    writeFileSync(join(rootRepo, 'README.md'), '# Repo readme\n');
    const gitRoot = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
        cwd: rootRepo,
        encoding: 'utf-8',
      }).trim();
    gitRoot('init', '-q');
    gitRoot('add', '.');
    gitRoot('commit', '-q', '-m', 'add root skill');
    const rootRepoUrl = pathToFileURL(rootRepo).href;

    const blobProject = join(root, 'blob-root-project');
    mkdirSync(join(blobProject, '.claude'), { recursive: true });
    expect(
      runCli(['add', rootRepoUrl, '-a', 'claude-code', 'codex', '-y'], blobProject).exitCode
    ).toBe(0);

    // Mirror a root GitHub blob install: only SKILL.md is written and lock records skill-file scope.
    const blobSkillDir = join(blobProject, '.agents', 'skills', 'root-skill');
    rmSync(join(blobSkillDir, 'README.md'));
    const blobLockPath = join(blobProject, 'skills-lock.json');
    const blobLock = JSON.parse(readFileSync(blobLockPath, 'utf-8'));
    blobLock.skills['root-skill'].computedHash = await computeSkillFileHash(blobSkillDir);
    blobLock.skills['root-skill'].computedHashScope = 'skill-file';
    writeFileSync(blobLockPath, JSON.stringify(blobLock, null, 2));

    // Delete upstream SKILL.md while keeping README.md.
    rmSync(join(rootRepo, 'SKILL.md'));
    gitRoot('add', '-A');
    gitRoot('commit', '-q', '-m', 'remove root skill');

    // Extra local file must prevent pruning.
    const extraFile = join(blobSkillDir, 'notes.txt');
    writeFileSync(extraFile, 'local note\n');
    const blockedPrune = runCli(['update', '-p', '-y', '--prune'], blobProject);
    expect(blockedPrune.stderr).toContain('local changes');
    expect(existsSync(join(blobSkillDir, 'SKILL.md'))).toBe(true);
    rmSync(extraFile);

    // Clean skill-file install must prune cleanly.
    const blobPrune = runCli(['update', '-p', '-y', '--prune'], blobProject);
    expect(blobPrune.exitCode, blobPrune.stderr).toBe(0);
    expect(existsSync(blobSkillDir)).toBe(false);
    expect(existsSync(join(blobProject, '.claude', 'skills', 'root-skill'))).toBe(false);
    expect(JSON.parse(readFileSync(blobLockPath, 'utf-8')).skills['root-skill']).toBeUndefined();
  });

  it('lists a project skill from a local path as skipped with a working reinstall command', () => {
    const source = join(root, 'team skills');
    const skillMd = join(source, 'beta', 'SKILL.md');
    mkdirSync(join(source, 'beta'), { recursive: true });
    writeFileSync(skillMd, '---\nname: beta\ndescription: beta\n---\n# beta v1\n');
    expect(runCli(['add', source, '-a', 'claude-code', '-y'], project).exitCode).toBe(0);
    writeFileSync(skillMd, '---\nname: beta\ndescription: beta\n---\n# beta v2\n');
    const quotedSource = shellQuote(source);
    const hint = quotedSource
      ? `To update: npx skills add ${quotedSource} --skill beta -y`
      : 'To update: reinstall manually; the source or skill name cannot be safely represented as a command.';

    for (const args of [
      ['update', '-p', '-y'],
      ['update', 'beta', '-p', '-y'],
      ['check', '-p'],
    ]) {
      const { stdout, exitCode } = runCli(args, project);
      expect(exitCode).toBe(0);
      expect(stdout).toContain('beta (Local path)');
      expect(stdout).toContain(hint);
      expect(stdout).not.toContain('No project skills to update');
      expect(stdout).not.toContain('No installed skills found');
    }

    // A checked Git skill must not make the run claim that everything is up to date.
    expect(add().exitCode).toBe(0);
    const mixed = runCli(['update', '-p', '-y'], project).stdout;
    expect(mixed).toContain('1 project skill(s) already up to date');
    expect(mixed).toContain(hint);

    const json = runCli(['update', '-p', '-y', '--json'], project).stdout;
    expect(JSON.parse(json)).toContainEqual({
      name: 'beta',
      scope: 'project',
      source: expect.stringContaining('team skills'),
      status: 'skipped',
      hash: null,
      reason: 'Local path',
    });

    const reinstall = ['add', source, '--skill', 'beta', '-a', 'claude-code', '-y'];
    expect(runCli(reinstall, project).exitCode).toBe(0);
    expect(readFileSync(join(project, '.claude', 'skills', 'beta', 'SKILL.md'), 'utf-8')).toContain(
      '# beta v2'
    );
  });

  it('check reports local changes and update reinstalls a skill whose folder was deleted', () => {
    expect(add().exitCode).toBe(0);

    // Local edit -> check exits 1 and reports local changes without claiming an upstream update
    const skillMd = join(project, '.claude', 'skills', 'alpha', 'SKILL.md');
    writeFileSync(skillMd, readFileSync(skillMd, 'utf-8') + 'edited\n');
    const checkResult = runCli(['check'], project);
    expect(checkResult.exitCode).toBe(1);
    expect(checkResult.stdout).toContain('alpha has local changes');
    expect(checkResult.stdout).not.toContain('alpha has an update');
    expect(readFileSync(skillMd, 'utf-8')).toContain('edited');

    // Missing skill folder -> update restores it from the locked source
    rmSync(join(project, '.claude', 'skills', 'alpha'), { recursive: true });
    const lockPath = join(project, 'skills-lock.json');
    const before = readFileSync(lockPath);
    const missing = runCli(['check', '-p', '--json'], project);
    expect(missing.exitCode).toBe(1);
    expect(JSON.parse(missing.stdout)).toEqual([
      {
        name: 'alpha',
        scope: 'project',
        source: repoUrl,
        status: 'missing',
        hash: JSON.parse(before.toString()).skills.alpha.computedHash,
      },
    ]);
    expect(existsSync(join(project, '.claude', 'skills', 'alpha'))).toBe(false);
    expect(readFileSync(lockPath)).toEqual(before);

    const updateResult = update();
    expect(updateResult.exitCode).toBe(0);
    expect(updateResult.stdout).toContain('Updated alpha');
    expect(existsSync(skillMd)).toBe(true);
  });
});

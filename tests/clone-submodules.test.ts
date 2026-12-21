import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import { pathToFileURL } from 'url';
import { runCli } from '../src/utils/test-utils.ts';

describe('submodules of a cloned source', () => {
  let root: string;
  let repo: string | undefined;
  let project: string;
  let env: Record<string, string>;
  let trace: string;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'protocol.file.allow=always', ...args],
      { cwd, encoding: 'utf-8', stdio: 'pipe' }
    ).trim();

  const makeRepo = (name: string, files: Record<string, string>): string => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q', '-b', 'main');
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(dir, path, '..'), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', name);
    return dir;
  };

  const skillMd = (name: string, description = name) =>
    `---\nname: ${name}\ndescription: ${description}\n---\n`;
  const addFrom = (source: string, ...args: string[]) =>
    runCli(['add', pathToFileURL(source).href, '-a', 'universal', '-y', ...args], project, env);
  const addSubmodule = (dir: string, submodule: string, path: string) =>
    git(dir, 'submodule', 'add', '-q', pathToFileURL(submodule).href, path);
  const getBaseRepo = (): string => {
    if (!repo) {
      const lib = makeRepo('lib', { 'helper.sh': 'echo helper\n' });
      const team = makeRepo('team', { 'SKILL.md': skillMd('team-skill') });
      const big = makeRepo('big', { 'README.md': 'no skills here\n' });
      const hidden = makeRepo('hidden', { 'SKILL.md': skillMd('hidden-skill') });

      repo = makeRepo('repo', { 'skills/alpha/SKILL.md': skillMd('alpha') });
      addSubmodule(repo, lib, 'skills/alpha/lib');
      addSubmodule(repo, team, 'skills/team');
      addSubmodule(repo, big, 'vendor/big');
      addSubmodule(repo, hidden, 'extra/hidden');
      git(repo, 'commit', '-q', '-m', 'submodules');
    }
    return repo;
  };
  const add = (...args: string[]) => addFrom(getBaseRepo(), ...args);
  const installed = (...path: string[]) => join(project, '.agents', 'skills', ...path);
  const readInstalled = (...path: string[]) =>
    readFileSync(installed(...path), 'utf-8').replace(/\r\n/g, '\n');
  const fetched = (path: string) =>
    existsSync(trace) && readFileSync(trace, 'utf-8').includes(`--path ${path} `);
  const unixOnly = it.skipIf(process.platform === 'win32');

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'skills-submodules-'));
    repo = undefined;
    project = join(root, 'project');
    mkdirSync(project, { recursive: true });
    trace = join(root, 'git-trace.log');
    env = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'protocol.file.allow',
      GIT_CONFIG_VALUE_0: 'always',
      GIT_TRACE: trace,
    };
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('fetches only the searched submodules for a named skill', () => {
    const result = add('--skill', 'alpha');

    expect(result.exitCode).toBe(0);
    expect(fetched('skills/team')).toBe(true);
    expect(fetched('vendor/big')).toBe(false);
    expect(fetched('extra/hidden')).toBe(false);
    expect(readInstalled('alpha', 'lib', 'helper.sh')).toBe('echo helper\n');
  });

  it('finds a named skill that is itself a searched submodule', () => {
    const result = add('--skill', 'team-skill');

    expect(result.exitCode).toBe(0);
    expect(fetched('skills/team')).toBe(true);
    expect(fetched('vendor/big')).toBe(false);
    expect(fetched('extra/hidden')).toBe(false);
    expect(existsSync(installed('team-skill', 'SKILL.md'))).toBe(true);
  });

  it('fetches the searched submodules when no skill is named', () => {
    const result = add('--list');

    expect(fetched('skills/team')).toBe(true);
    expect(fetched('vendor/big')).toBe(false);
    expect(fetched('extra/hidden')).toBe(false);
    expect(result.stdout).toContain('alpha');
    expect(result.stdout).toContain('team-skill');
  });

  it('fetches the searched submodules for a glob', () => {
    const result = add('--skill', 'team-*');

    expect(result.exitCode).toBe(0);
    expect(fetched('skills/team')).toBe(true);
    expect(fetched('vendor/big')).toBe(false);
    expect(existsSync(installed('team-skill', 'SKILL.md'))).toBe(true);
  });

  it('fetches searched submodules only as deep as discovery walks', () => {
    const third = makeRepo('third', { 'README.md': 'third\n' });
    const fourth = makeRepo('fourth', { 'README.md': 'fourth\n' });
    const deep = makeRepo('deep', { 'skills/local/SKILL.md': skillMd('local') });
    addSubmodule(deep, third, 'skills/x/y/third');
    addSubmodule(deep, fourth, 'skills/p/q/r/fourth');
    git(deep, 'commit', '-q', '-m', 'submodules');

    const result = addFrom(deep, '--list');

    expect(result.stdout).toContain('local');
    expect(fetched('skills/x/y/third')).toBe(true);
    expect(fetched('skills/p/q/r/fourth')).toBe(false);
  });

  it('fetches every submodule with --full-depth', () => {
    const result = add('--skill', 'alpha', '--full-depth');

    expect(result.exitCode).toBe(0);
    expect(fetched('vendor/big')).toBe(true);
    expect(readInstalled('alpha', 'lib', 'helper.sh')).toBe('echo helper\n');
  });

  unixOnly('fetches the submodules inside a skill reached through a symlinked folder', () => {
    const lib = makeRepo('linked-lib', { 'helper.sh': 'echo linked\n' });
    const linked = makeRepo('linked', { 'agent-skills/beta/SKILL.md': skillMd('beta') });
    addSubmodule(linked, lib, 'agent-skills/beta/lib');
    mkdirSync(join(linked, '.claude'));
    symlinkSync('../agent-skills', join(linked, '.claude', 'skills'));
    git(linked, 'add', '-A');
    git(linked, 'commit', '-q', '-m', 'link');

    const result = addFrom(linked, '--skill', 'beta');

    expect(result.exitCode).toBe(0);
    expect(readInstalled('beta', 'lib', 'helper.sh')).toBe('echo linked\n');
  });

  it('prefers a named skill in a searched submodule over a deeper copy', () => {
    const fromSubmodule = makeRepo('foo', { 'SKILL.md': skillMd('foo', 'from-submodule') });
    const shadowed = makeRepo('shadowed', {
      'examples/x/foo/SKILL.md': skillMd('foo', 'from-example'),
    });
    addSubmodule(shadowed, fromSubmodule, 'skills/foo');
    git(shadowed, 'commit', '-q', '-m', 'submodule');

    const result = addFrom(shadowed, '--skill', 'foo');

    expect(result.exitCode).toBe(0);
    expect(readFileSync(installed('foo', 'SKILL.md'), 'utf-8')).toContain('from-submodule');
  });

  it('fetches the submodules anywhere in a root-level skill', () => {
    const lib = makeRepo('root-lib', { 'helper.sh': 'echo root\n' });
    const rootSkill = makeRepo('root-skill', { 'SKILL.md': skillMd('root-skill') });
    addSubmodule(rootSkill, lib, 'vendor/deep/lib');
    git(rootSkill, 'commit', '-q', '-m', 'submodule');

    const result = addFrom(rootSkill, '--skill', 'root-skill');

    expect(result.exitCode).toBe(0);
    expect(readInstalled('root-skill', 'vendor', 'deep', 'lib', 'helper.sh')).toBe('echo root\n');
  });

  it('keeps the submodule files of a skill on update', () => {
    const baseRepo = getBaseRepo();
    expect(add('--skill', 'alpha').exitCode).toBe(0);
    writeFileSync(join(baseRepo, 'skills', 'alpha', 'SKILL.md'), skillMd('alpha', 'alpha v2'));
    git(baseRepo, 'commit', '-q', '-am', 'v2');

    const result = runCli(['update', '-y'], project, env);

    expect(result.exitCode).toBe(0);
    expect(readFileSync(installed('alpha', 'SKILL.md'), 'utf-8')).toContain('alpha v2');
    expect(readInstalled('alpha', 'lib', 'helper.sh')).toBe('echo helper\n');
  });

  it('fetches every submodule when a named skill is outside the searched ones', () => {
    const result = add('--skill', 'hidden-skill');

    expect(result.exitCode).toBe(0);
    expect(fetched('vendor/big')).toBe(true);
    expect(fetched('extra/hidden')).toBe(true);
    expect(existsSync(installed('hidden-skill', 'SKILL.md'))).toBe(true);
  });

  it('fetches every submodule when only a full search finds skills', () => {
    const pkgB = makeRepo('pkg-b', { 'SKILL.md': skillMd('pkg-b') });
    const packages = makeRepo('packages', { 'packages/a/SKILL.md': skillMd('pkg-a') });
    addSubmodule(packages, pkgB, 'packages/b');
    git(packages, 'commit', '-q', '-m', 'submodule');

    const result = addFrom(packages, '--list');

    expect(result.stdout).toContain('pkg-a');
    expect(result.stdout).toContain('pkg-b');
  });

  unixOnly('fetches every submodule when a searched folder links into one', () => {
    const hub = makeRepo('hub', { 'skills/hub-skill/SKILL.md': skillMd('hub-skill') });
    const linking = makeRepo('linking', { 'skills/local/SKILL.md': skillMd('local') });
    addSubmodule(linking, hub, 'vendor/hub');
    mkdirSync(join(linking, '.claude'));
    symlinkSync('../vendor/hub/skills', join(linking, '.claude', 'skills'));
    git(linking, 'add', '-A');
    git(linking, 'commit', '-q', '-m', 'link');

    const result = addFrom(linking, '--list');

    expect(result.stdout).toContain('local');
    expect(result.stdout).toContain('hub-skill');
  });

  it('finds a same-named skill in a searched submodule first, as before', async () => {
    const fromSubmodule = makeRepo('a-foo', { 'SKILL.md': skillMd('foo', 'from-submodule') });
    const duplicated = makeRepo('duplicated', {
      'skills/z-foo/SKILL.md': skillMd('foo', 'from-main'),
      'skills/other/SKILL.md': skillMd('other'),
    });
    addSubmodule(duplicated, fromSubmodule, 'skills/a-foo');
    git(duplicated, 'commit', '-q', '-m', 'submodule');

    const result = addFrom(duplicated, '--skill', 'foo');

    expect(result.exitCode).toBe(0);
    expect(readFileSync(installed('foo', 'SKILL.md'), 'utf-8')).toContain('from-submodule');

    for (const [key, value] of Object.entries({
      ...env,
      HOME: join(root, 'home'),
      USERPROFILE: join(root, 'home'),
      XDG_CONFIG_HOME: join(root, 'home', '.config'),
      XDG_STATE_HOME: join(root, 'home', '.local', 'state'),
      DISABLE_TELEMETRY: '1',
    })) {
      vi.stubEnv(key, value);
    }
    const api = await import('../src/index.ts');
    const error = await api
      .installSkills(pathToFileURL(duplicated).href, {
        cwd: join(root, 'api-project'),
        skills: ['foo'],
        duplicates: 'error',
      })
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(error).toMatchObject({ code: 'SKILLS_DUPLICATE_SKILL_NAME' });
  });

  unixOnly('fetches every submodule when a SKILL.md links into one', () => {
    const upstreamSkill = makeRepo('upstream-skill', {
      'SKILL.md': skillMd('wrapped'),
      'ref.md': 'reference\n',
    });
    const wrapping = makeRepo('wrapping', { 'plain/SKILL.md': skillMd('plain') });
    addSubmodule(wrapping, upstreamSkill, 'wrapped/upstream');
    symlinkSync('upstream/SKILL.md', join(wrapping, 'wrapped', 'SKILL.md'));
    git(wrapping, 'add', '-A');
    git(wrapping, 'commit', '-q', '-m', 'link');

    const result = addFrom(wrapping, '--list');

    expect(result.stdout).toContain('plain');
    expect(result.stdout).toContain('wrapped');
  });

  it('checks out the submodules before one that fails, as before', () => {
    const pub = makeRepo('pub', { 'x/pubskill/SKILL.md': skillMd('pubskill') });
    const gone = makeRepo('gone', { 'README.md': 'v1\n' });
    writeFileSync(join(gone, 'README.md'), 'v2\n');
    git(gone, 'commit', '-q', '-am', 'v2');
    const failing = makeRepo('failing', { 'README.md': 'failing\n' });
    addSubmodule(failing, pub, 'aaa/pub');
    addSubmodule(failing, gone, 'skills/bad');
    git(failing, 'commit', '-q', '-m', 'submodules');
    git(gone, 'reset', '-q', '--hard', 'HEAD~1');
    git(gone, 'reflog', 'expire', '--expire=now', '--all');
    git(gone, 'gc', '-q', '--prune=now');

    const result = addFrom(failing, '--list');

    expect(result.stdout + result.stderr).toContain('failed to initialize Git submodules');
    expect(result.stdout).toContain('pubskill');
  });

  it('fetches every submodule when a gitlink has no .gitmodules entry, as before', () => {
    const lib = makeRepo('orphan-lib', { 'helper.sh': 'echo orphan\n' });
    const orphaned = makeRepo('orphaned', { 'skills/alpha/SKILL.md': skillMd('alpha') });
    addSubmodule(orphaned, lib, 'skills/alpha/lib');
    makeRepo('orphaned/vendor/orphan', { 'README.md': 'embedded\n' });
    git(orphaned, 'add', 'vendor/orphan');
    git(orphaned, 'commit', '-q', '-m', 'embedded repository');

    const result = addFrom(orphaned, '--skill', 'alpha');

    expect(result.exitCode).toBe(0);
    expect(result.stdout + result.stderr).toContain('failed to initialize Git submodules');
    expect(existsSync(installed('alpha', 'lib', 'helper.sh'))).toBe(false);
  });

  it('reports a skipped skill as often as before', () => {
    const hiddenSkill = makeRepo('hidden-only', { 'SKILL.md': skillMd('hidden-skill') });
    const broken = makeRepo('broken', { 'skills/broken/SKILL.md': '# no frontmatter\n' });
    addSubmodule(broken, hiddenSkill, 'extra/hidden');
    git(broken, 'commit', '-q', '-m', 'submodule');

    const result = addFrom(broken, '--skill', 'hidden-skill');

    expect(result.exitCode).toBe(0);
    expect((result.stdout + result.stderr).split('SKILLS_SKILL_SKIPPED').length - 1).toBe(1);
  });

  unixOnly(
    'does not fetch unused submodules based on whether an external symlink target exists on host',
    () => {
      const existingHostFile = join(root, 'existing-host-file');
      const missingHostFile = join(root, 'missing-host-file');
      writeFileSync(existingHostFile, 'secret\n');

      for (const [name, target] of [
        ['existing', existingHostFile],
        ['missing', missingHostFile],
      ] as const) {
        const unused = makeRepo(`unused-${name}`, { 'README.md': 'unused\n' });
        const probing = makeRepo(`probing-${name}`, {
          'skills/alpha/SKILL.md': skillMd('alpha'),
        });
        addSubmodule(probing, unused, 'vendor/unused');
        symlinkSync(target, join(probing, 'probe-link'));
        mkdirSync(join(probing, '.claude'), { recursive: true });
        symlinkSync(target, join(probing, '.claude', 'skills'));
        git(probing, 'add', '-A');
        git(probing, 'commit', '-q', '-m', 'external symlink');

        trace = join(root, `git-trace-${name}.log`);
        env = { ...env, GIT_TRACE: trace };
        const result = addFrom(probing, '--skill', 'alpha');

        expect(result.exitCode).toBe(0);
        expect(fetched('vendor/unused')).toBe(false);
      }
    }
  );

  unixOnly(
    'ignores an external SKILL.md symlink above a nested skill for discovery and submodule fetches',
    () => {
      const existingHostFile = join(root, 'existing-host-skill.md');
      const missingHostFile = join(root, 'missing-host-skill.md');
      writeFileSync(existingHostFile, skillMd('host-secret'));

      const outcomes: Array<{ stdout: string; fetchedSubmodules: string[] }> = [];
      for (const [name, target] of [
        ['existing', existingHostFile],
        ['missing', missingHostFile],
      ] as const) {
        const unused = makeRepo(`unused-nested-${name}`, { 'README.md': 'unused\n' });
        const probing = makeRepo(`probing-nested-${name}`, {
          'skills/category/nested/SKILL.md': skillMd('nested'),
        });
        addSubmodule(probing, unused, 'vendor/unused');
        symlinkSync(target, join(probing, 'skills', 'category', 'SKILL.md'));
        git(probing, 'add', '-A');
        git(probing, 'commit', '-q', '-m', 'external SKILL.md symlink');

        trace = join(root, `git-trace-nested-${name}.log`);
        env = { ...env, GIT_TRACE: trace };
        const result = addFrom(probing, '--list');

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('nested');
        expect(result.stdout).not.toContain('host-secret');
        expect(fetched('vendor/unused')).toBe(false);
        const traceLog = existsSync(trace) ? readFileSync(trace, 'utf-8') : '';
        const fetchedSubmodules = [...traceLog.matchAll(/--path (\S+) /g)].map((m) => m[1]);
        outcomes.push({
          stdout: result.stdout
            .replaceAll(pathToFileURL(probing).href, '<source>')
            .replace(/^(?:[◒◐◓◑]\s+[^\n◇]*)+/gm, ''),
          fetchedSubmodules,
        });
      }

      expect(outcomes[0]).toEqual(outcomes[1]);
    }
  );
});

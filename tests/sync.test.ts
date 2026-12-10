import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { join, resolve } from 'path';
import { execFileSync } from 'child_process';
import { pathToFileURL } from 'url';
import { tmpdir } from 'os';
import { runCli } from '../src/utils/test-utils.ts';
import { computeLegacySkillFolderHash } from '../src/lock/local.ts';

function skillMd(name: string, description = `${name} description`): string {
  return `---
name: ${name}
description: ${description}
---

# ${name}
Instructions.
`;
}

describe('sync command', () => {
  let testDir: string;

  /** Declare direct dependencies in the project's package.json. */
  function declareDeps(deps: string[], devDeps: string[] = []): void {
    writeFileSync(
      join(testDir, 'package.json'),
      JSON.stringify({
        name: 'test-project',
        dependencies: Object.fromEntries(deps.map((d) => [d, '*'])),
        devDependencies: Object.fromEntries(devDeps.map((d) => [d, '*'])),
      })
    );
  }

  /** Create node_modules/<pkg> with a package.json and return its path. */
  function createPackage(pkg: string, version = '1.0.0'): string {
    const pkgDir = join(testDir, 'node_modules', pkg);
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: pkg, version }));
    return pkgDir;
  }

  function writeSkill(dir: string, name: string): void {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), skillMd(name));
  }

  beforeEach(() => {
    testDir = join(
      tmpdir(),
      `skills-sync-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it.each(['sync', 'experimental_sync'])('%s installs packaged skills', (command) => {
    declareDeps(['my-lib']);
    writeSkill(join(createPackage('my-lib'), 'skills', 'helper'), 'helper');

    const result = runCli([command, '-y', '-a', 'claude-code'], testDir);

    expect(result.exitCode).toBe(0);
    expect(existsSync(join(testDir, '.claude', 'skills', 'helper', 'SKILL.md'))).toBe(true);
    const lock = JSON.parse(readFileSync(join(testDir, 'skills-lock.json'), 'utf-8'));
    expect(lock.skills.helper.sourceType).toBe('node_modules');
  });

  describe('package discovery', () => {
    it('finds SKILL.md at the package root', () => {
      declareDeps(['my-skill-pkg']);
      writeSkill(createPackage('my-skill-pkg'), 'root-skill');

      const result = runCli(['sync', '-y', '-a', 'claude-code'], testDir);
      expect(result.stdout).toContain('root-skill');
      expect(result.stdout).toContain('my-skill-pkg');
    });

    it('finds skills in skills/ and dist/skills/', () => {
      declareDeps(['my-lib']);
      const pkgDir = createPackage('my-lib');
      writeSkill(join(pkgDir, 'skills', 'helper-skill'), 'helper-skill');
      writeSkill(join(pkgDir, 'dist', 'skills', 'built-skill'), 'built-skill');

      const result = runCli(['sync', '-y', '-a', 'claude-code'], testDir);
      expect(result.stdout).toContain('helper-skill');
      expect(result.stdout).toContain('built-skill');
      expect(result.stdout).toContain('my-lib');
    });

    it('finds skills in scoped packages', () => {
      declareDeps(['@acme/tools']);
      writeSkill(createPackage('@acme/tools'), 'acme-tool');

      const result = runCli(['sync', '-y', '-a', 'claude-code'], testDir);
      expect(result.stdout).toContain('acme-tool');
      expect(result.stdout).toContain('@acme/tools');
    });

    it('reads devDependencies too', () => {
      declareDeps([], ['dev-tool']);
      writeSkill(createPackage('dev-tool'), 'dev-skill');

      const result = runCli(['sync', '-y', '-a', 'claude-code'], testDir);
      expect(result.stdout).toContain('dev-skill');
    });

    it('reads optionalDependencies and peerDependencies', () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({
          optionalDependencies: { 'opt-tool': '*', 'not-installed': '*' },
          peerDependencies: { 'peer-tool': '*' },
        })
      );
      writeSkill(createPackage('opt-tool'), 'opt-skill');
      writeSkill(createPackage('peer-tool'), 'peer-skill');

      const result = runCli(['sync', '-y', '-a', 'claude-code'], testDir);

      expect(result.exitCode).toBe(0);
      expect(existsSync(join(testDir, '.agents', 'skills', 'opt-skill'))).toBe(true);
      expect(existsSync(join(testDir, '.agents', 'skills', 'peer-skill'))).toBe(true);
    });

    it('ignores packages that are not direct dependencies', () => {
      declareDeps(['direct-pkg']);
      writeSkill(createPackage('direct-pkg'), 'direct-skill');
      writeSkill(createPackage('transitive-pkg'), 'transitive-skill');

      const result = runCli(['sync', '-y', '-a', 'claude-code'], testDir);
      expect(result.stdout).toContain('direct-skill');
      expect(result.stdout).not.toContain('transitive-skill');
      expect(existsSync(join(testDir, '.agents', 'skills', 'transitive-skill'))).toBe(false);
    });

    it('ignores other folders inside a package', () => {
      declareDeps(['my-lib']);
      const pkgDir = createPackage('my-lib');
      writeSkill(join(pkgDir, 'examples', 'demo'), 'example-skill');
      writeSkill(join(pkgDir, '.agents', 'skills', 'consumed'), 'consumed-skill');

      const result = runCli(['sync', '-y', '-a', 'claude-code'], testDir);
      expect(result.stdout).toContain('No skills found');
    });

    it('follows a symlinked package directory (pnpm layout)', () => {
      declareDeps(['linked-pkg']);
      const storeDir = join(testDir, 'node_modules', '.pnpm', 'linked-pkg@1.0.0', 'node_modules');
      const realPkgDir = join(storeDir, 'linked-pkg');
      mkdirSync(realPkgDir, { recursive: true });
      writeFileSync(
        join(realPkgDir, 'package.json'),
        JSON.stringify({ name: 'linked-pkg', version: '1.0.0' })
      );
      writeSkill(join(realPkgDir, 'skills', 'linked-skill'), 'linked-skill');
      symlinkSync(realPkgDir, join(testDir, 'node_modules', 'linked-pkg'), 'dir');

      const result = runCli(['sync', '-y', '-a', 'claude-code'], testDir);
      expect(result.stdout).toContain('linked-skill');
    });

    it('shows no skills found when dependencies ship none', () => {
      declareDeps(['plain-pkg']);
      createPackage('plain-pkg');

      const result = runCli(['sync', '-y'], testDir);
      expect(result.stdout).toContain('No skills found');
    });

    it('does nothing on a first sync without a package.json', () => {
      writeSkill(createPackage('orphan-pkg'), 'orphan-skill');

      const result = runCli(['sync', '-y', '-a', 'claude-code', '--gitignore'], testDir);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('No skills found');
      expect(result.stdout).toContain('Nothing to sync.');
      for (const path of ['.agents', '.claude', 'skills-lock.json', '.gitignore']) {
        expect(existsSync(join(testDir, path))).toBe(false);
      }
    });

    it('reports a read error for a directory at the root manifest path', () => {
      const manifest = join(realpathSync(testDir), 'package.json');
      mkdirSync(manifest);

      const result = runCli(['sync', '-y'], testDir);

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('SKILLS_INVALID_ROOT_PACKAGE_JSON');
      expect(result.stdout).toContain(manifest);
      expect(result.stdout).toContain('EISDIR');
    });

    it('reports a read error for a dangling root manifest symlink', () => {
      const manifest = join(realpathSync(testDir), 'package.json');
      symlinkSync(join(testDir, 'missing'), manifest, 'junction');

      const result = runCli(['sync', '-y'], testDir);

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('SKILLS_INVALID_ROOT_PACKAGE_JSON');
      expect(result.stdout).toContain(manifest);
      expect(result.stdout).toContain('ENOENT');
    });

    it.each(['null', '[]'])('rejects %s as a project manifest', (json) => {
      const manifest = join(realpathSync(testDir), 'package.json');
      writeFileSync(manifest, json);

      const result = runCli(['sync', '-y'], testDir);

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('SKILLS_INVALID_ROOT_PACKAGE_JSON');
      expect(result.stdout).toContain(manifest);
      expect(result.stdout).toContain('Expected a JSON object');
    });
  });

  describe('skills-lock.json', () => {
    it('records package, version and skill path', () => {
      declareDeps(['my-pkg']);
      const pkgDir = createPackage('my-pkg', '2.3.4');
      writeSkill(join(pkgDir, 'skills', 'lock-test-skill'), 'lock-test-skill');

      runCli(['sync', '-y', '-a', 'claude-code'], testDir);

      const lock = JSON.parse(readFileSync(join(testDir, 'skills-lock.json'), 'utf-8'));
      expect(lock.version).toBe(2);
      expect(lock.skills['lock-test-skill']).toEqual({
        source: 'my-pkg',
        sourceType: 'node_modules',
        skillPath: 'skills/lock-test-skill/SKILL.md',
        version: '2.3.4',
        computedHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
    });

    it('records SKILL.md as the path for a root skill', () => {
      declareDeps(['my-pkg']);
      writeSkill(createPackage('my-pkg'), 'root-skill');

      runCli(['sync', '-y', '-a', 'claude-code'], testDir);

      const lock = JSON.parse(readFileSync(join(testDir, 'skills-lock.json'), 'utf-8'));
      expect(lock.skills['root-skill'].skillPath).toBe('SKILL.md');
    });

    it('sorts skills alphabetically', () => {
      const names = ['zebra-skill', 'alpha-skill', 'mid-skill'];
      declareDeps(names);
      for (const name of names) writeSkill(createPackage(name), name);

      runCli(['sync', '-y', '-a', 'claude-code'], testDir);

      const keys = Object.keys(
        JSON.parse(readFileSync(join(testDir, 'skills-lock.json'), 'utf-8')).skills
      );
      expect(keys).toEqual(['alpha-skill', 'mid-skill', 'zebra-skill']);
    });
  });

  describe('--frozen-lockfile', () => {
    const lockPath = () => join(testDir, 'skills-lock.json');
    const sync = (...flags: string[]) =>
      runCli(['sync', '-y', '-a', 'claude-code', ...flags], testDir);
    const installed = (name: string) => existsSync(join(testDir, '.agents', 'skills', name));

    /** A project with one packaged skill, synced once so the lock matches it. */
    function syncedProject(): { skillDir: string; lock: string } {
      declareDeps(['my-pkg']);
      const skillDir = join(createPackage('my-pkg', '1.0.0'), 'skills', 'helper');
      writeSkill(skillDir, 'helper');
      sync();
      rmSync(join(testDir, '.agents'), { recursive: true });
      rmSync(join(testDir, '.claude'), { recursive: true });
      return { skillDir, lock: readFileSync(lockPath(), 'utf-8') };
    }

    it('installs skills that match the lock without touching it', () => {
      const { lock } = syncedProject();

      const result = sync('--frozen-lockfile');

      expect(result.exitCode).toBe(0);
      expect(installed('helper')).toBe(true);
      expect(readFileSync(lockPath(), 'utf-8')).toBe(lock);
    });

    it('fails when a packaged skill is not in the lock', () => {
      declareDeps(['my-pkg']);
      writeSkill(join(createPackage('my-pkg'), 'skills', 'helper'), 'helper');

      const result = sync('--frozen-lockfile');

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('helper is not in skills-lock.json');
      expect(installed('helper')).toBe(false);
      expect(existsSync(lockPath())).toBe(false);
    });

    it('fails when a packaged skill changed since the lock was written', () => {
      const { skillDir, lock } = syncedProject();
      writeFileSync(join(skillDir, 'SKILL.md'), skillMd('helper', 'changed'));

      const result = sync('--frozen-lockfile');

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('helper has changed');
      expect(installed('helper')).toBe(false);
      expect(readFileSync(lockPath(), 'utf-8')).toBe(lock);
    });

    it('fails when the package version changed', () => {
      const { lock } = syncedProject();
      createPackage('my-pkg', '1.1.0');

      const result = sync('--frozen-lockfile');

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('version 1.1.0, skills-lock.json has 1.0.0');
      expect(readFileSync(lockPath(), 'utf-8')).toBe(lock);
    });

    it('fails when the lock has a skill no dependency provides anymore', () => {
      const { lock } = syncedProject();
      rmSync(join(testDir, 'node_modules', 'my-pkg'), { recursive: true });

      const result = sync('--frozen-lockfile');

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('helper is no longer provided by a dependency');
      expect(readFileSync(lockPath(), 'utf-8')).toBe(lock);
    });

    describe('with a v1 lock', () => {
      /** Synced and still linked, with the lock rewritten as v1 holding its trusted hash. */
      async function v1Project(): Promise<{ skillDir: string; lock: string }> {
        declareDeps(['my-pkg']);
        const skillDir = join(createPackage('my-pkg', '1.0.0'), 'skills', 'helper');
        writeSkill(skillDir, 'helper');
        sync();
        const lock = JSON.parse(readFileSync(lockPath(), 'utf-8'));
        lock.version = 1;
        lock.skills.helper.computedHash = await computeLegacySkillFolderHash(skillDir);
        writeFileSync(lockPath(), JSON.stringify(lock, null, 2) + '\n');
        return { skillDir, lock: readFileSync(lockPath(), 'utf-8') };
      }

      it('accepts installed skills that match the v1 hash', async () => {
        const { lock } = await v1Project();

        const result = sync('--frozen-lockfile');

        expect(result.exitCode).toBe(0);
        expect(readFileSync(lockPath(), 'utf-8')).toBe(lock);
      });

      it('rejects a packaged skill changed after the v1 lock was written', async () => {
        const { skillDir, lock } = await v1Project();
        writeFileSync(join(skillDir, 'SKILL.md'), skillMd('helper', 'tampered'));

        const result = sync('--frozen-lockfile');

        expect(result.exitCode).toBe(1);
        expect(result.stdout).toContain('helper has no content hash');
        expect(readFileSync(lockPath(), 'utf-8')).toBe(lock);
      });
    });

    it('is the default in CI and --no-frozen-lockfile turns it off', () => {
      declareDeps(['my-pkg']);
      writeSkill(join(createPackage('my-pkg'), 'skills', 'helper'), 'helper');

      const frozen = runCli(['sync', '-y', '-a', 'claude-code'], testDir, { CI: 'true' });
      expect(frozen.exitCode).toBe(1);
      expect(existsSync(lockPath())).toBe(false);

      const thawed = runCli(['sync', '-y', '-a', 'claude-code', '--no-frozen-lockfile'], testDir, {
        CI: 'true',
      });
      expect(thawed.exitCode).toBe(0);
      expect(existsSync(lockPath())).toBe(true);
    });
  });

  describe('linking', () => {
    it('returns a nonzero exit code when a packaged skill cannot be installed', () => {
      declareDeps(['my-lib']);
      writeSkill(join(createPackage('my-lib'), 'skills', 'helper'), 'helper');
      writeFileSync(join(testDir, '.agents'), 'not a directory');

      const result = runCli(['sync', '-y', '-a', 'codex'], testDir);

      expect(result.stdout).toContain('Failed to install');
      expect(result.exitCode).toBe(1);
    });

    const sync = () => runCli(['sync', '-y', '-a', 'claude-code'], testDir);
    const canonical = (name: string) => join(testDir, '.agents', 'skills', name);
    const linkTarget = (path: string) => resolve(join(path, '..'), readlinkSync(path));

    it('links the canonical dir into node_modules and agent dirs to the canonical dir', () => {
      declareDeps(['my-lib']);
      const skillDir = join(createPackage('my-lib'), 'skills', 'linked');
      writeSkill(skillDir, 'linked');
      mkdirSync(join(testDir, '.claude'));

      sync();

      expect(lstatSync(canonical('linked')).isSymbolicLink()).toBe(true);
      expect(realpathSync(canonical('linked'))).toBe(realpathSync(skillDir));
      const agentDir = join(testDir, '.claude', 'skills', 'linked');
      expect(lstatSync(agentDir).isSymbolicLink()).toBe(true);
      expect(linkTarget(agentDir)).toBe(canonical('linked'));
    });

    it('relinks on every run without changing the result', () => {
      declareDeps(['my-lib']);
      writeSkill(join(createPackage('my-lib'), 'skills', 'stable'), 'stable');

      sync();
      const result = sync();

      expect(result.stdout).toContain('Synced 1 skill');
      expect(lstatSync(canonical('stable')).isSymbolicLink()).toBe(true);
    });

    it('sees package updates through the link', () => {
      declareDeps(['my-lib']);
      const skillDir = join(createPackage('my-lib'), 'skills', 'live');
      writeSkill(skillDir, 'live');
      sync();

      writeFileSync(join(skillDir, 'SKILL.md'), skillMd('live', 'updated description'));

      expect(readFileSync(join(canonical('live'), 'SKILL.md'), 'utf-8')).toContain(
        'updated description'
      );
    });

    it('copies with --copy', () => {
      declareDeps(['my-lib']);
      writeSkill(join(createPackage('my-lib'), 'skills', 'copied'), 'copied');

      runCli(['sync', '-y', '-a', 'claude-code', '--copy'], testDir);

      const agentDir = join(testDir, '.claude', 'skills', 'copied');
      expect(lstatSync(agentDir).isDirectory()).toBe(true);
      expect(existsSync(join(agentDir, 'SKILL.md'))).toBe(true);
    });

    it('creates a named agent directory with --copy', () => {
      declareDeps(['my-lib']);
      writeSkill(join(createPackage('my-lib'), 'skills', 'windsurf-copy'), 'windsurf-copy');

      runCli(['sync', '-y', '-a', 'windsurf', '--copy'], testDir);

      expect(existsSync(join(testDir, '.windsurf', 'skills', 'windsurf-copy', 'SKILL.md'))).toBe(
        true
      );
    });

    it('replaces a copy made by an earlier sync with a link', () => {
      declareDeps(['my-lib']);
      const skillDir = join(createPackage('my-lib'), 'skills', 'migrated');
      writeSkill(skillDir, 'migrated');
      writeSkill(canonical('migrated'), 'migrated');
      writeFileSync(
        join(testDir, 'skills-lock.json'),
        JSON.stringify({
          version: 2,
          skills: {
            migrated: { source: 'my-lib', sourceType: 'node_modules', computedHash: 'stale' },
          },
        })
      );

      sync();

      expect(lstatSync(canonical('migrated')).isSymbolicLink()).toBe(true);
      expect(realpathSync(canonical('migrated'))).toBe(realpathSync(skillDir));
    });

    it('changes nothing with --dry-run', () => {
      declareDeps(['my-lib']);
      writeSkill(join(createPackage('my-lib'), 'skills', 'planned'), 'planned');

      const result = runCli(['sync', '-y', '-a', 'claude-code', '--dry-run'], testDir);

      expect(result.stdout).toContain('planned');
      expect(result.stdout).toContain('Dry run');
      expect(existsSync(canonical('planned'))).toBe(false);
      expect(existsSync(join(testDir, 'skills-lock.json'))).toBe(false);
    });
  });

  describe('conflicts', () => {
    const sync = () => runCli(['sync', '-y', '-a', 'claude-code'], testDir);
    const canonical = (name: string) => join(testDir, '.agents', 'skills', name);

    it('never shadows a skill installed with skills add', () => {
      declareDeps(['my-lib']);
      writeSkill(join(createPackage('my-lib'), 'skills', 'shared'), 'shared');
      writeSkill(canonical('shared'), 'shared');
      writeFileSync(
        join(testDir, 'skills-lock.json'),
        JSON.stringify({
          version: 2,
          skills: { shared: { source: 'owner/repo', sourceType: 'github', computedHash: 'x' } },
        })
      );

      const result = sync();

      expect(result.stdout).toContain('Skipped');
      expect(result.stdout).toContain('skills add');
      expect(lstatSync(canonical('shared')).isDirectory()).toBe(true);
      const lock = JSON.parse(readFileSync(join(testDir, 'skills-lock.json'), 'utf-8'));
      expect(lock.skills.shared.sourceType).toBe('github');
    });

    it('never replaces a hand-written skill directory', () => {
      declareDeps(['my-lib']);
      writeSkill(join(createPackage('my-lib'), 'skills', 'mine'), 'mine');
      writeSkill(canonical('mine'), 'mine');
      writeFileSync(join(canonical('mine'), 'notes.md'), 'keep me');

      const result = sync();

      expect(result.stdout).toContain('Skipped');
      expect(result.stdout).toContain('already exists');
      expect(existsSync(join(canonical('mine'), 'notes.md'))).toBe(true);
    });

    it('never replaces a symlink that points elsewhere', () => {
      declareDeps(['my-lib']);
      writeSkill(join(createPackage('my-lib'), 'skills', 'elsewhere'), 'elsewhere');
      const other = join(testDir, 'other-skill');
      writeSkill(other, 'elsewhere');
      mkdirSync(join(testDir, '.agents', 'skills'), { recursive: true });
      symlinkSync(other, canonical('elsewhere'), 'dir');

      const result = sync();

      expect(result.stdout).toContain('Skipped');
      expect(result.stdout).toContain('is a symlink to');
      expect(realpathSync(canonical('elsewhere'))).toBe(realpathSync(other));
    });

    it('installs neither when two packages ship the same skill name', () => {
      declareDeps(['pkg-a', 'pkg-b']);
      writeSkill(join(createPackage('pkg-a'), 'skills', 'migrate'), 'migrate');
      writeSkill(join(createPackage('pkg-b'), 'skills', 'migrate'), 'migrate');

      const result = sync();

      expect(result.stdout).toContain('pkg-a');
      expect(result.stdout).toContain('pkg-b');
      expect(result.stdout).toContain('Nothing to sync');
      expect(existsSync(canonical('migrate'))).toBe(false);
    });
  });

  describe('cleanup', () => {
    const sync = (...flags: string[]) =>
      runCli(['sync', '-y', '-a', 'claude-code', ...flags], testDir);
    const canonical = (name: string) => join(testDir, '.agents', 'skills', name);
    const readLock = () => JSON.parse(readFileSync(join(testDir, 'skills-lock.json'), 'utf-8'));

    /** Install `gone` from `old-lib` and `kept` from `my-lib`, then drop `old-lib`. */
    function syncThenRemoveDependency(...firstSyncFlags: string[]): void {
      declareDeps(['old-lib', 'my-lib']);
      writeSkill(join(createPackage('old-lib'), 'skills', 'gone'), 'gone');
      writeSkill(join(createPackage('my-lib'), 'skills', 'kept'), 'kept');
      mkdirSync(join(testDir, '.claude'));
      sync(...firstSyncFlags);
      declareDeps(['my-lib']);
    }

    it('removes links and lock entries for a dependency that was removed', () => {
      syncThenRemoveDependency();

      const result = sync();

      expect(result.stdout).toContain('Removed');
      expect(existsSync(canonical('gone'))).toBe(false);
      expect(existsSync(join(testDir, '.claude', 'skills', 'gone'))).toBe(false);
      expect(readLock().skills.gone).toBeUndefined();
      expect(lstatSync(canonical('kept')).isSymbolicLink()).toBe(true);
      expect(readLock().skills.kept).toBeDefined();
    });

    it('removes skills when the last dependency is removed', () => {
      declareDeps(['old-lib']);
      writeSkill(join(createPackage('old-lib'), 'skills', 'gone'), 'gone');
      const gitignore = join(testDir, '.gitignore');
      writeFileSync(gitignore, 'node_modules/\n');
      expect(sync().exitCode).toBe(0);
      expect(readFileSync(gitignore, 'utf-8')).toContain('/.agents/skills/gone');
      declareDeps([]);

      const result = sync();

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('No skills found');
      expect(result.stdout).toContain('Removed');
      expect(existsSync(canonical('gone'))).toBe(false);
      expect(existsSync(join(testDir, '.claude', 'skills', 'gone'))).toBe(false);
      expect(readLock().skills).toEqual({});
      expect(readFileSync(gitignore, 'utf-8')).toBe('node_modules/\n');
    });

    it.each([
      { mode: '--copy', flags: ['--no-frozen-lockfile'] },
      { mode: '--symlink', flags: ['--no-frozen-lockfile'] },
      { mode: '--symlink', flags: ['--dry-run', '--no-frozen-lockfile'] },
      { mode: '--symlink', flags: ['--frozen-lockfile'] },
    ])('preserves synced files on invalid root JSON ($mode $flags)', ({ mode, flags }) => {
      declareDeps(['my-lib']);
      const source = join(createPackage('my-lib'), 'skills', 'helper');
      writeSkill(source, 'helper');
      const gitignore = join(testDir, '.gitignore');
      writeFileSync(gitignore, 'node_modules/\n');

      expect(sync(mode, '--no-remote', '--no-frozen-lockfile').exitCode).toBe(0);
      const agentDir = join(testDir, '.claude', 'skills', 'helper');
      const dirs = [canonical('helper'), agentDir];
      const files = [
        ...dirs.map((dir) => join(dir, 'SKILL.md')),
        join(source, 'SKILL.md'),
        join(testDir, 'skills-lock.json'),
        gitignore,
      ];
      const snapshot = () => ({
        contents: files.map((file) => (existsSync(file) ? readFileSync(file, 'utf-8') : null)),
        links: dirs.map((dir) =>
          existsSync(dir) && lstatSync(dir).isSymbolicLink() ? readlinkSync(dir) : null
        ),
      });
      expect(readFileSync(join(agentDir, 'SKILL.md'), 'utf-8')).toBe(skillMd('helper'));
      expect(readLock().skills.helper.sourceType).toBe('node_modules');
      expect(readFileSync(gitignore, 'utf-8')).toContain('/.claude/skills/helper');
      const before = snapshot();
      expect(before.links).toEqual(
        mode === '--copy' ? [null, null] : [expect.any(String), expect.any(String)]
      );
      const manifest = join(realpathSync(testDir), 'package.json');
      writeFileSync(manifest, '{"dependencies":');

      const result = sync(mode, '--no-remote', '--gitignore', ...flags);

      expect.soft(result.exitCode).toBe(1);
      expect.soft(result.stdout).toContain('SKILLS_INVALID_ROOT_PACKAGE_JSON');
      expect.soft(result.stdout).toContain(manifest);
      expect.soft(result.stdout).toContain('Unexpected end of JSON input');
      expect.soft(result.stdout).not.toMatch(/No skills found|no longer provided|Would remove/);
      expect(snapshot()).toEqual(before);
    });

    it('removes copies made with --copy', () => {
      syncThenRemoveDependency('--copy');
      expect(lstatSync(join(testDir, '.claude', 'skills', 'gone')).isDirectory()).toBe(true);

      sync();

      expect(existsSync(join(testDir, '.claude', 'skills', 'gone'))).toBe(false);
    });

    it('keeps a skills/<name> folder sync did not write', () => {
      syncThenRemoveDependency();
      // OpenClaw's project skills dir is `skills/`, an ordinary repo folder.
      const own = join(testDir, 'skills', 'gone');
      writeSkill(own, 'gone');
      writeFileSync(join(own, 'notes.md'), 'my work');

      const result = sync();

      expect(readFileSync(join(own, 'notes.md'), 'utf-8')).toBe('my work');
      expect(result.stderr).toContain('SKILLS_REMOVE_UNMANAGED_DIR_KEPT');
      expect(existsSync(canonical('gone'))).toBe(false);
      expect(readLock().skills.gone).toBeUndefined();
    });

    it('removes an unmodified copy sync made in skills/<name>', () => {
      syncThenRemoveDependency('-a', 'openclaw', '--copy');
      expect(lstatSync(join(testDir, 'skills', 'gone')).isDirectory()).toBe(true);

      sync();

      expect(existsSync(join(testDir, 'skills', 'gone'))).toBe(false);
    });

    it('removes an unmodified copy sync made for Eve in agent/skills/<name>', () => {
      // Eve rewrites SKILL.md frontmatter, so its copy never hashes to computedHash
      syncThenRemoveDependency('-a', 'eve');
      const eveCopy = join(testDir, 'agent', 'skills', 'gone');
      expect(lstatSync(eveCopy).isDirectory()).toBe(true);

      const result = sync();

      expect(existsSync(eveCopy)).toBe(false);
      expect(result.stderr).not.toContain('SKILLS_REMOVE_UNMANAGED_DIR_KEPT');
    });

    it('keeps an Eve copy the user edited', () => {
      syncThenRemoveDependency('-a', 'eve');
      const eveCopy = join(testDir, 'agent', 'skills', 'gone');
      writeFileSync(join(eveCopy, 'notes.md'), 'my work');

      const result = sync();

      expect(readFileSync(join(eveCopy, 'notes.md'), 'utf-8')).toBe('my work');
      expect(result.stderr).toContain('SKILLS_REMOVE_UNMANAGED_DIR_KEPT');
    });

    it('keeps a hand-written canonical folder whose hash does not match a remapped sync lock entry', () => {
      declareDeps([]);
      const handwritten = canonical('代码审查');
      writeSkill(handwritten, '代码审查', 'My hand-written skill');
      writeFileSync(join(handwritten, 'notes.md'), 'keep me');
      writeFileSync(
        join(testDir, 'skills-lock.json'),
        JSON.stringify({
          version: 2,
          skills: {
            代码审查: {
              source: 'pkg-a',
              sourceType: 'node_modules',
              version: '1.0.0',
              computedHash: '0'.repeat(64),
            },
          },
        })
      );

      sync();

      expect(readFileSync(join(handwritten, 'notes.md'), 'utf-8')).toBe('keep me');
      expect(readLock().skills['代码审查']).toBeUndefined();
    });

    it('refuses to overwrite a hand-written canonical folder when a remapped sync lock entry exists', () => {
      declareDeps(['pkg-a']);
      writeSkill(join(createPackage('pkg-a'), 'skills', 'review'), '代码审查', 'From package');
      const handwritten = canonical('代码审查');
      writeSkill(handwritten, '代码审查', 'My hand-written skill');
      writeFileSync(join(handwritten, 'notes.md'), 'keep me');
      writeFileSync(
        join(testDir, 'skills-lock.json'),
        JSON.stringify({
          version: 2,
          skills: {
            代码审查: {
              source: 'pkg-a',
              sourceType: 'node_modules',
              version: '1.0.0',
              computedHash: '0'.repeat(64),
            },
          },
        })
      );

      sync();

      expect(readFileSync(join(handwritten, 'notes.md'), 'utf-8')).toBe('keep me');
    });

    it('never removes skills installed with skills add or written by hand', () => {
      declareDeps([]);
      writeSkill(canonical('added'), 'added');
      writeSkill(canonical('handwritten'), 'handwritten');
      writeFileSync(
        join(testDir, 'skills-lock.json'),
        JSON.stringify({
          version: 2,
          skills: { added: { source: 'owner/repo', sourceType: 'github', computedHash: 'x' } },
        })
      );

      sync();

      expect(existsSync(join(canonical('added'), 'SKILL.md'))).toBe(true);
      expect(existsSync(join(canonical('handwritten'), 'SKILL.md'))).toBe(true);
      expect(readLock().skills.added).toBeDefined();
    });

    it('keeps everything with --no-cleanup', () => {
      syncThenRemoveDependency();

      sync('--no-cleanup');

      expect(lstatSync(canonical('gone')).isSymbolicLink()).toBe(true);
      expect(readLock().skills.gone).toBeDefined();
    });

    it('only reports with --dry-run', () => {
      syncThenRemoveDependency();

      const result = sync('--dry-run');

      expect(result.stdout).toContain('Would remove');
      expect(result.stdout).toContain('gone');
      expect(lstatSync(canonical('gone')).isSymbolicLink()).toBe(true);
      expect(readLock().skills.gone).toBeDefined();
    });
  });

  describe('filters', () => {
    const sync = (...flags: string[]) =>
      runCli(['sync', '-y', '-a', 'claude-code', ...flags], testDir);
    const installed = (name: string) => existsSync(join(testDir, '.agents', 'skills', name));

    beforeEach(() => {
      declareDeps(['@acme/tools', '@acme/docs', 'other-lib']);
      writeSkill(join(createPackage('@acme/tools'), 'skills', 'tool-a'), 'tool-a');
      const docs = createPackage('@acme/docs');
      writeSkill(join(docs, 'skills', 'docs-a'), 'docs-a');
      writeSkill(join(docs, 'skills', 'docs-b'), 'docs-b');
      writeSkill(join(createPackage('other-lib'), 'skills', 'other-a'), 'other-a');
    });

    it('--include <package> keeps only matching packages', () => {
      sync('--include', '@acme/*');

      expect(installed('tool-a')).toBe(true);
      expect(installed('docs-a')).toBe(true);
      expect(installed('other-a')).toBe(false);
    });

    it('--exclude <package> skips every skill of the package', () => {
      sync('--exclude', '@acme/docs', 'other-lib');

      expect(installed('tool-a')).toBe(true);
      expect(installed('docs-a')).toBe(false);
      expect(installed('docs-b')).toBe(false);
      expect(installed('other-a')).toBe(false);
    });

    it('--exclude <package>#<skill> skips one skill of the package', () => {
      sync('--exclude', '@acme/docs#docs-a');

      expect(installed('docs-a')).toBe(false);
      expect(installed('docs-b')).toBe(true);
    });

    it('--include <package>#<skill> accepts a glob for the skill', () => {
      sync('--include', '@acme/docs#*-b');

      expect(installed('docs-a')).toBe(false);
      expect(installed('docs-b')).toBe(true);
      expect(installed('tool-a')).toBe(false);
    });

    it('a bare pattern matches package names, not skill names', () => {
      sync('--exclude', 'docs-a');

      expect(installed('docs-a')).toBe(true);
    });

    it('--exclude wins over --include', () => {
      sync('--include', '@acme/**', '--exclude', '@acme/docs');

      expect(installed('tool-a')).toBe(true);
      expect(installed('docs-a')).toBe(false);
    });

    it('excluding a skill that was installed earlier removes it', () => {
      sync();
      expect(installed('docs-a')).toBe(true);

      sync('--exclude', '@acme/docs#docs-a');

      expect(installed('docs-a')).toBe(false);
      expect(installed('docs-b')).toBe(true);
    });

    it('resolves a name conflict by excluding one copy', () => {
      declareDeps(['pkg-a', 'pkg-b']);
      writeSkill(join(createPackage('pkg-a'), 'skills', 'migrate'), 'migrate');
      writeSkill(join(createPackage('pkg-b'), 'skills', 'migrate'), 'migrate');

      const conflicted = sync();
      expect(conflicted.stdout).toContain('--exclude pkg-b#migrate');

      sync('--exclude', 'pkg-b#migrate');

      const lock = JSON.parse(readFileSync(join(testDir, 'skills-lock.json'), 'utf-8'));
      expect(lock.skills.migrate.source).toBe('pkg-a');
    });
  });

  describe('skills field', () => {
    const sync = (...flags: string[]) =>
      runCli(['sync', '-y', '-a', 'claude-code', ...flags], testDir);
    const installed = (name: string) => existsSync(join(testDir, '.agents', 'skills', name));
    const readLock = () => JSON.parse(readFileSync(join(testDir, 'skills-lock.json'), 'utf-8'));

    function writePackageJson(dir: string, data: Record<string, unknown>): void {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'package.json'), JSON.stringify(data));
    }

    /** The project's package.json with the given direct deps and `skills` field. */
    function declareProject(deps: string[], skills: unknown): void {
      writePackageJson(testDir, {
        name: 'test-project',
        dependencies: Object.fromEntries(deps.map((d) => [d, '*'])),
        skills,
      });
    }

    /** A package at `dir` that only declares a `skills` field (a skills pack). */
    function createPack(dir: string, name: string, skills: unknown): void {
      writePackageJson(dir, { name, version: '1.0.0', skills });
    }

    it('installs the skills of an npm: target named by the project', () => {
      declareProject([], ['npm:transitive-lib']);
      writeSkill(join(createPackage('transitive-lib'), 'skills', 'helper'), 'helper');

      sync();

      expect(installed('helper')).toBe(true);
      expect(readLock().skills.helper).toMatchObject({ source: 'transitive-lib', via: '.' });
    });

    it('resolves a pack entry from the pack itself (pnpm layout)', () => {
      declareProject(['my-pack'], undefined);
      const pack = join(testDir, 'node_modules', 'my-pack');
      createPack(pack, 'my-pack', ['npm:nested-lib']);
      const nested = join(pack, 'node_modules', 'nested-lib');
      writePackageJson(nested, { name: 'nested-lib', version: '2.0.0' });
      writeSkill(join(nested, 'skills', 'nested'), 'nested');

      sync();

      expect(installed('nested')).toBe(true);
      expect(readLock().skills.nested).toMatchObject({
        source: 'nested-lib',
        version: '2.0.0',
        via: 'my-pack',
      });
    });

    it('keeps only the skills an object entry names', () => {
      declareProject([], [{ source: 'npm:multi-lib', skills: ['wanted'] }]);
      const lib = createPackage('multi-lib');
      writeSkill(join(lib, 'skills', 'wanted'), 'wanted');
      writeSkill(join(lib, 'skills', 'unwanted'), 'unwanted');

      sync();

      expect(installed('wanted')).toBe(true);
      expect(installed('unwanted')).toBe(false);
    });

    it('follows npm: chains and stops at cycles', () => {
      declareProject(['pack-a'], undefined);
      createPack(join(testDir, 'node_modules', 'pack-a'), 'pack-a', ['npm:pack-b']);
      createPack(join(testDir, 'node_modules', 'pack-b'), 'pack-b', ['npm:pack-a', 'npm:leaf']);
      writeSkill(join(createPackage('leaf'), 'skills', 'leaf-skill'), 'leaf-skill');

      const result = sync();

      expect(result.exitCode).toBe(0);
      expect(installed('leaf-skill')).toBe(true);
      expect(readLock().skills['leaf-skill'].via).toBe('pack-b');
    });

    it('installs a skill once when two packs name the same package', () => {
      declareProject(['pack-a', 'pack-b'], undefined);
      createPack(join(testDir, 'node_modules', 'pack-a'), 'pack-a', ['npm:shared-lib']);
      createPack(join(testDir, 'node_modules', 'pack-b'), 'pack-b', ['npm:shared-lib']);
      writeSkill(join(createPackage('shared-lib'), 'skills', 'shared'), 'shared');

      sync();

      expect(installed('shared')).toBe(true);
    });

    it('prefers a direct dependency over a transitive package with the same skill', () => {
      declareProject(['direct-lib', 'my-pack'], undefined);
      writeSkill(join(createPackage('direct-lib'), 'skills', 'migrate'), 'migrate');
      createPack(join(testDir, 'node_modules', 'my-pack'), 'my-pack', ['npm:far-lib']);
      writeSkill(join(createPackage('far-lib'), 'skills', 'migrate'), 'migrate');

      const result = sync();

      expect(result.stdout).toContain('closer to the project');
      expect(readLock().skills.migrate.source).toBe('direct-lib');
    });

    it('stops when the project names a package that is not installed', () => {
      declareProject(['ok-lib'], ['npm:missing-lib']);
      writeSkill(join(createPackage('ok-lib'), 'skills', 'ok'), 'ok');

      const result = sync();

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('cannot resolve "npm:missing-lib"');
      expect(installed('ok')).toBe(false);
    });

    it('stops on a malformed project field', () => {
      declareProject([], [{ source: 'npm:x', ref: 'v1' }]);

      const result = sync();

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('"ref" cannot be used');
    });

    it('warns and continues when a dependency names a package that is not installed', () => {
      declareProject(['my-pack', 'ok-lib'], undefined);
      createPack(join(testDir, 'node_modules', 'my-pack'), 'my-pack', ['npm:missing-lib']);
      writeSkill(join(createPackage('ok-lib'), 'skills', 'ok'), 'ok');

      const result = sync();

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('my-pack: cannot resolve "npm:missing-lib"');
      expect(installed('ok')).toBe(true);
    });

    it('ignores a dependency whose "skills" key is not an array', () => {
      declareProject(['odd-lib'], undefined);
      createPack(join(testDir, 'node_modules', 'odd-lib'), 'odd-lib', { something: 'else' });

      const result = sync();

      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain('odd-lib:');
    });

    it('removes field skills when the pack is removed', () => {
      declareProject(['my-pack'], undefined);
      createPack(join(testDir, 'node_modules', 'my-pack'), 'my-pack', ['npm:far-lib']);
      writeSkill(join(createPackage('far-lib'), 'skills', 'far'), 'far');
      sync();
      expect(installed('far')).toBe(true);

      declareProject([], undefined);
      sync();

      expect(installed('far')).toBe(false);
    });
  });

  describe('remote skills field entries', () => {
    const sync = (...flags: string[]) =>
      runCli(['sync', '-y', '-a', 'claude-code', ...flags], testDir);
    const canonical = (name: string) => join(testDir, '.agents', 'skills', name);
    const readLock = () => JSON.parse(readFileSync(join(testDir, 'skills-lock.json'), 'utf-8'));

    /** A local git repository with one skills/<name> folder per name; returns its file:// URL. */
    function createSkillsRepo(dirName: string, names: string[]): string {
      const repo = join(testDir, '..', `${testDir.split(/[\\/]/).pop()}-${dirName}`);
      for (const name of names) writeSkill(join(repo, 'skills', name), name);
      const git = (...args: string[]) =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
          cwd: repo,
          stdio: 'ignore',
        });
      git('init', '-q');
      git('add', '.');
      git('commit', '-q', '-m', 'skills');
      return pathToFileURL(repo).href;
    }

    function declareProject(deps: string[], skills: unknown): void {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({
          name: 'test-project',
          dependencies: Object.fromEntries(deps.map((d) => [d, '*'])),
          skills,
        })
      );
    }

    function declarePack(skills: unknown): void {
      declareProject(['my-pack'], undefined);
      writeFileSync(
        join(createPackage('my-pack'), 'package.json'),
        JSON.stringify({ name: 'my-pack', skills })
      );
    }

    afterEach(() => {
      for (const suffix of ['repo', 'other']) {
        rmSync(join(testDir, '..', `${testDir.split(/[\\/]/).pop()}-${suffix}`), {
          recursive: true,
          force: true,
        });
      }
    });

    it('installs skills from a git source and records via', () => {
      const repo = createSkillsRepo('repo', ['remote-a']);
      declareProject([], [repo]);

      const result = sync();

      expect(result.exitCode).toBe(0);
      expect(lstatSync(canonical('remote-a')).isDirectory()).toBe(true);
      expect(readLock().skills['remote-a']).toMatchObject({
        source: repo,
        sourceType: 'git',
        via: '.',
      });
    });

    it('records the pack that requested the skill', () => {
      const repo = createSkillsRepo('repo', ['remote-a']);
      declareProject(['my-pack'], undefined);
      const pack = join(testDir, 'node_modules', 'my-pack');
      mkdirSync(pack, { recursive: true });
      writeFileSync(
        join(pack, 'package.json'),
        JSON.stringify({ name: 'my-pack', skills: [repo] })
      );

      sync();

      expect(readLock().skills['remote-a'].via).toBe('my-pack');
    });

    it('excludes remote skills declared by a package', () => {
      const repo = createSkillsRepo('repo', ['remote-a']);
      declarePack([repo]);

      const result = sync('--exclude', 'my-pack');

      expect(result.exitCode).toBe(0);
      expect(existsSync(canonical('remote-a'))).toBe(false);
    });

    it('includes remote skills by package and skill pattern', () => {
      declarePack([createSkillsRepo('repo', ['remote-a', 'remote-b'])]);

      const result = sync('--include', 'my-pack#*-b');

      expect(result.exitCode).toBe(0);
      expect(existsSync(canonical('remote-a'))).toBe(false);
      expect(existsSync(canonical('remote-b'))).toBe(true);
    });

    it('removes excluded remote skills without refetching the source', () => {
      const repo = createSkillsRepo('repo', ['remote-a', 'remote-b']);
      declarePack([repo]);
      sync();
      rmSync(new URL(repo), { recursive: true, force: true });

      const result = sync('--exclude', 'my-pack#remote-a');

      expect(result.exitCode).toBe(0);
      expect(existsSync(canonical('remote-a'))).toBe(false);
      expect(readLock().skills['remote-a']).toBeUndefined();
      expect(existsSync(canonical('remote-b'))).toBe(true);
    });

    it('removes an excluded remote package without fetching it', () => {
      const repo = createSkillsRepo('repo', ['remote-a']);
      declarePack([repo]);
      sync();
      rmSync(new URL(repo), { recursive: true, force: true });

      const result = sync('--exclude', 'my-pack');

      expect(result.exitCode).toBe(0);
      expect(existsSync(canonical('remote-a'))).toBe(false);
      expect(readLock().skills['remote-a']).toBeUndefined();
    });

    it('keeps a shared remote request when another package still includes it', () => {
      const repo = createSkillsRepo('repo', ['remote-a']);
      declareProject(['pack-a', 'pack-b'], undefined);
      for (const name of ['pack-a', 'pack-b']) {
        writeFileSync(
          join(createPackage(name), 'package.json'),
          JSON.stringify({ name, skills: [repo] })
        );
      }

      const result = sync('--exclude', 'pack-a');

      expect(result.exitCode).toBe(0);
      expect(existsSync(canonical('remote-a'))).toBe(true);
      expect(readLock().skills['remote-a'].via).toBe('pack-b');
    });

    it('keeps only the skills an object entry names', () => {
      const repo = createSkillsRepo('repo', ['remote-a', 'remote-b']);
      declareProject([], [{ source: repo, skills: ['remote-a'] }]);

      sync();

      expect(existsSync(canonical('remote-a'))).toBe(true);
      expect(existsSync(canonical('remote-b'))).toBe(false);
    });

    it('does not fetch again once installed', () => {
      const repo = createSkillsRepo('repo', ['remote-a']);
      declareProject([], [repo]);
      sync();
      rmSync(join(testDir, '..', `${testDir.split(/[\\/]/).pop()}-repo`), {
        recursive: true,
        force: true,
      });

      const result = sync();

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Nothing to sync');
      expect(existsSync(canonical('remote-a'))).toBe(true);
    });

    it('links cached remote skills for a newly selected agent without fetching', () => {
      const repo = createSkillsRepo('repo', ['remote-a']);
      declareProject([], [repo]);
      const first = runCli(['sync', '-y', '-a', 'codex'], testDir);
      expect(first.exitCode).toBe(0);
      const lockBefore = readLock();
      writeFileSync(join(canonical('remote-a'), 'notes.md'), 'preserve cached content');
      rmSync(new URL(repo), { recursive: true, force: true });

      const result = sync();

      expect(result.exitCode).toBe(0);
      expect(existsSync(join(testDir, '.claude', 'skills', 'remote-a'))).toBe(true);
      expect(realpathSync(join(testDir, '.claude', 'skills', 'remote-a'))).toBe(
        realpathSync(canonical('remote-a'))
      );
      expect(readLock()).toEqual(lockBefore);
      expect(readFileSync(join(canonical('remote-a'), 'notes.md'), 'utf-8')).toBe(
        'preserve cached content'
      );
    });

    it('only reports missing cached links with --dry-run', () => {
      const repo = createSkillsRepo('repo', ['remote-a']);
      declareProject([], [repo]);
      expect(runCli(['sync', '-y', '-a', 'codex'], testDir).exitCode).toBe(0);
      const lockBefore = readLock();
      rmSync(new URL(repo), { recursive: true, force: true });

      const result = sync('--dry-run');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('remote-a');
      expect(result.stdout).toContain('Dry run');
      expect(existsSync(join(testDir, '.claude'))).toBe(false);
      expect(readLock()).toEqual(lockBefore);
    });

    it('preserves a foreign agent destination when repairing cached links', () => {
      const repo = createSkillsRepo('repo', ['remote-a']);
      declareProject([], [repo]);
      expect(runCli(['sync', '-y', '-a', 'codex'], testDir).exitCode).toBe(0);
      const lockBefore = readLock();
      const destination = join(testDir, '.claude', 'skills', 'remote-a');
      writeSkill(destination, 'my-own-skill');
      rmSync(new URL(repo), { recursive: true, force: true });

      const result = sync();

      expect(result.exitCode).toBe(0);
      expect(lstatSync(destination).isDirectory()).toBe(true);
      expect(readFileSync(join(destination, 'SKILL.md'), 'utf-8')).toContain('my-own-skill');
      expect(readLock()).toEqual(lockBefore);
    });

    it('returns nonzero when a cached agent link cannot be created', () => {
      const repo = createSkillsRepo('repo', ['remote-a']);
      declareProject([], [repo]);
      expect(runCli(['sync', '-y', '-a', 'codex'], testDir).exitCode).toBe(0);
      const lockBefore = readLock();
      writeFileSync(join(testDir, '.claude'), 'blocked');
      rmSync(new URL(repo), { recursive: true, force: true });

      const result = sync();

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('Failed to install');
      expect(readLock()).toEqual(lockBefore);
      expect(existsSync(join(canonical('remote-a'), 'SKILL.md'))).toBe(true);
    });

    it('installs again when the skill folder is gone', () => {
      const repo = createSkillsRepo('repo', ['remote-a']);
      declareProject([], [repo]);
      sync();
      rmSync(canonical('remote-a'), { recursive: true, force: true });

      sync();

      expect(existsSync(join(canonical('remote-a'), 'SKILL.md'))).toBe(true);
    });

    it('removes skills that no field requests anymore', () => {
      const repo = createSkillsRepo('repo', ['remote-a']);
      declareProject([], [repo]);
      sync();

      declareProject([], []);
      sync();

      expect(existsSync(canonical('remote-a'))).toBe(false);
      expect(readLock().skills['remote-a']).toBeUndefined();
    });

    it('--no-remote neither installs nor removes remote skills', () => {
      const repo = createSkillsRepo('repo', ['remote-a', 'remote-b']);
      declareProject([], [{ source: repo, skills: ['remote-a'] }]);
      sync();

      declareProject([], [{ source: repo, skills: ['remote-b'] }]);
      sync('--no-remote');

      expect(existsSync(canonical('remote-a'))).toBe(true);
      expect(existsSync(canonical('remote-b'))).toBe(false);
    });

    it('prefers a skill shipped by a dependency', () => {
      const repo = createSkillsRepo('repo', ['shared']);
      declareProject(['my-lib'], [repo]);
      writeSkill(join(createPackage('my-lib'), 'skills', 'shared'), 'shared');

      const result = sync();

      expect(result.stdout).toContain('another source in this sync provides it');
      expect(lstatSync(canonical('shared')).isSymbolicLink()).toBe(true);
      expect(readLock().skills.shared.sourceType).toBe('node_modules');
    });

    it('never shadows a skill installed with skills add', () => {
      const repo = createSkillsRepo('repo', ['remote-a']);
      declareProject([], [repo]);
      writeSkill(canonical('remote-a'), 'remote-a');
      writeFileSync(join(canonical('remote-a'), 'mine.md'), 'keep');
      writeFileSync(
        join(testDir, 'skills-lock.json'),
        JSON.stringify({
          version: 2,
          skills: { 'remote-a': { source: 'owner/repo', sourceType: 'github', computedHash: 'x' } },
        })
      );

      const result = sync();

      expect(result.stdout).toContain('installed with `skills add`');
      expect(existsSync(join(canonical('remote-a'), 'mine.md'))).toBe(true);
    });

    it('reports a failing source and still installs the rest', () => {
      const missing = pathToFileURL(join(testDir, 'no-such-repo')).href;
      declareProject(['my-lib'], [missing]);
      writeSkill(join(createPackage('my-lib'), 'skills', 'shipped'), 'shipped');

      const result = sync();

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('Failed to install from');
      expect(lstatSync(canonical('shipped')).isSymbolicLink()).toBe(true);
    });

    it('stops on a project entry that is not a git source', () => {
      declareProject([], ['./local-skills']);

      const result = sync();

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('is not a git source');
    });
  });

  describe('--recursive', () => {
    const sync = (...flags: string[]) =>
      runCli(['sync', '-y', '-a', 'claude-code', ...flags], testDir);
    const installed = (name: string) => existsSync(join(testDir, '.agents', 'skills', name));
    const readLock = () => JSON.parse(readFileSync(join(testDir, 'skills-lock.json'), 'utf-8'));

    function writeJson(path: string, data: Record<string, unknown>): void {
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, JSON.stringify(data));
    }

    /** A package at `dir` that ships one skill. */
    function createSkillPackage(dir: string, name: string, skill: string): void {
      writeJson(join(dir, 'package.json'), { name, version: '1.0.0' });
      writeSkill(join(dir, 'skills', skill), skill);
    }

    it('reads the dependencies of npm workspace packages (hoisted)', () => {
      writeJson(join(testDir, 'package.json'), { name: 'root', workspaces: ['packages/*'] });
      writeJson(join(testDir, 'packages', 'app', 'package.json'), {
        name: '@acme/app',
        dependencies: { 'lib-a': '*' },
      });
      createSkillPackage(join(testDir, 'node_modules', 'lib-a'), 'lib-a', 'skill-a');

      sync();
      expect(installed('skill-a')).toBe(false);

      sync('--recursive');
      expect(installed('skill-a')).toBe(true);
    });

    it('continues past malformed dependency and workspace manifests', () => {
      writeJson(join(testDir, 'package.json'), {
        name: 'root',
        workspaces: ['packages/*'],
        dependencies: { 'bad-lib': '*', 'good-lib': '*' },
      });
      createSkillPackage(join(testDir, 'node_modules', 'good-lib'), 'good-lib', 'skill-a');
      const badLib = createPackage('bad-lib');
      writeSkill(join(badLib, 'skills', 'broken'), 'broken');
      writeFileSync(join(badLib, 'package.json'), '{"dependencies":');
      const badWorkspace = join(testDir, 'packages', 'bad');
      mkdirSync(badWorkspace, { recursive: true });
      writeFileSync(join(badWorkspace, 'package.json'), '{"dependencies":');

      const result = sync('--recursive');

      expect(result.exitCode).toBe(0);
      expect(installed('skill-a')).toBe(true);
      expect(installed('broken')).toBe(false);
    });

    it('reads pnpm workspace packages and their own node_modules', () => {
      writeJson(join(testDir, 'package.json'), { name: 'root' });
      writeFileSync(
        join(testDir, 'pnpm-workspace.yaml'),
        "packages:\n  - 'apps/*'\n  - '!apps/legacy'\n"
      );
      writeJson(join(testDir, 'apps', 'web', 'package.json'), {
        name: 'web',
        dependencies: { 'lib-b': '*' },
      });
      createSkillPackage(join(testDir, 'apps', 'web', 'node_modules', 'lib-b'), 'lib-b', 'skill-b');
      writeJson(join(testDir, 'apps', 'legacy', 'package.json'), {
        name: 'legacy',
        dependencies: { 'lib-c': '*' },
      });
      createSkillPackage(
        join(testDir, 'apps', 'legacy', 'node_modules', 'lib-c'),
        'lib-c',
        'skill-c'
      );

      sync('-r');

      expect(installed('skill-b')).toBe(true);
      expect(installed('skill-c')).toBe(false);
    });

    it('prefers a root dependency over a workspace dependency with the same skill', () => {
      writeJson(join(testDir, 'package.json'), {
        name: 'root',
        workspaces: ['packages/*'],
        dependencies: { 'root-lib': '*' },
      });
      createSkillPackage(join(testDir, 'node_modules', 'root-lib'), 'root-lib', 'shared');
      writeJson(join(testDir, 'packages', 'app', 'package.json'), {
        name: 'app',
        dependencies: { 'app-lib': '*' },
      });
      createSkillPackage(
        join(testDir, 'packages', 'app', 'node_modules', 'app-lib'),
        'app-lib',
        'shared'
      );

      const result = sync('-r');

      expect(result.stdout).toContain('closer to the project');
      expect(readLock().skills.shared.source).toBe('root-lib');
    });

    it('installs neither when two workspaces ship different copies of a skill', () => {
      writeJson(join(testDir, 'package.json'), { name: 'root', workspaces: ['packages/*'] });
      for (const app of ['one', 'two']) {
        writeJson(join(testDir, 'packages', app, 'package.json'), {
          name: app,
          dependencies: { 'shared-lib': '*' },
        });
        createSkillPackage(
          join(testDir, 'packages', app, 'node_modules', 'shared-lib'),
          'shared-lib',
          'shared'
        );
      }

      const result = sync('-r');

      expect(result.stdout).toContain('--exclude shared-lib#shared');
      expect(installed('shared')).toBe(false);
    });

    it('reads the skills field of a workspace package', () => {
      writeJson(join(testDir, 'package.json'), { name: 'root', workspaces: ['packages/*'] });
      writeJson(join(testDir, 'packages', 'app', 'package.json'), {
        name: 'app',
        skills: ['npm:far-lib'],
      });
      createSkillPackage(join(testDir, 'node_modules', 'far-lib'), 'far-lib', 'far');

      sync('-r');

      expect(readLock().skills.far).toMatchObject({ source: 'far-lib', via: 'app' });
    });
  });

  describe('.gitignore management', () => {
    const gitignorePath = () => join(testDir, '.gitignore');
    const sync = (...flags: string[]) =>
      runCli(['sync', '-y', '-a', 'claude-code', ...flags], testDir);

    function initGitRepo(): void {
      execFileSync('git', ['init', '-q'], { cwd: testDir });
    }

    function gitUntracked(): string[] {
      const out = execFileSync('git', ['status', '--porcelain', '-uall'], {
        cwd: testDir,
        encoding: 'utf-8',
      });
      return out
        .split('\n')
        .filter((line) => line.startsWith('?? '))
        .map((line) => line.slice(3));
    }

    it('auto creates .gitignore in a git repo and git ignores vendored symlinks', () => {
      initGitRepo();
      declareDeps(['my-lib']);
      writeSkill(join(createPackage('my-lib'), 'skills', 'helper'), 'helper');

      const result = sync();

      expect(result.exitCode).toBe(0);
      expect(readFileSync(gitignorePath(), 'utf-8')).toBe(
        '# skills:start\n/.agents/skills/helper\n/.claude/skills/helper\n# skills:end\n'
      );
      const untracked = gitUntracked();
      expect(untracked).not.toContain('.agents/skills/helper');
      expect(untracked).not.toContain('.claude/skills/helper');
    });

    it('auto ignores copied skill directories in --copy mode', () => {
      initGitRepo();
      declareDeps(['my-lib']);
      writeSkill(join(createPackage('my-lib'), 'skills', 'helper'), 'helper');

      const result = sync('--copy');

      expect(result.exitCode).toBe(0);
      expect(readFileSync(gitignorePath(), 'utf-8')).toBe(
        '# skills:start\n/.claude/skills/helper\n# skills:end\n'
      );
      const untracked = gitUntracked();
      expect(untracked.some((f) => f.startsWith('.claude/skills/helper'))).toBe(false);
    });

    it('auto updates an existing .gitignore even without .git and is idempotent', () => {
      writeFileSync(gitignorePath(), 'node_modules/\ndist/\n');
      declareDeps(['my-lib']);
      writeSkill(join(createPackage('my-lib'), 'skills', 'helper'), 'helper');

      const first = sync();
      expect(first.exitCode).toBe(0);
      const expected =
        'node_modules/\ndist/\n\n# skills:start\n/.agents/skills/helper\n/.claude/skills/helper\n# skills:end\n';
      expect(readFileSync(gitignorePath(), 'utf-8')).toBe(expected);

      const second = sync();
      expect(second.exitCode).toBe(0);
      expect(readFileSync(gitignorePath(), 'utf-8')).toBe(expected);
      expect(second.stdout).not.toContain('Updated .gitignore');
    });

    it('auto does not create .gitignore outside a git repo when none exists', () => {
      declareDeps(['my-lib']);
      writeSkill(join(createPackage('my-lib'), 'skills', 'helper'), 'helper');

      const result = sync();

      expect(result.exitCode).toBe(0);
      expect(existsSync(gitignorePath())).toBe(false);
    });

    it('--gitignore and --gitignore=always create .gitignore outside a git repo', () => {
      declareDeps(['my-lib']);
      writeSkill(join(createPackage('my-lib'), 'skills', 'helper'), 'helper');

      const result = sync('--gitignore');

      expect(result.exitCode).toBe(0);
      expect(readFileSync(gitignorePath(), 'utf-8')).toBe(
        '# skills:start\n/.agents/skills/helper\n/.claude/skills/helper\n# skills:end\n'
      );
    });

    it('--no-gitignore and --gitignore=never leave .gitignore untouched', () => {
      initGitRepo();
      writeFileSync(gitignorePath(), 'node_modules/\n');
      declareDeps(['my-lib']);
      writeSkill(join(createPackage('my-lib'), 'skills', 'helper'), 'helper');

      expect(sync('--no-gitignore').exitCode).toBe(0);
      expect(readFileSync(gitignorePath(), 'utf-8')).toBe('node_modules/\n');

      expect(sync('--gitignore=never').exitCode).toBe(0);
      expect(readFileSync(gitignorePath(), 'utf-8')).toBe('node_modules/\n');
    });

    it('uses the last flag when --gitignore and --no-gitignore are combined and rejects invalid values', () => {
      declareDeps(['my-lib']);
      writeSkill(join(createPackage('my-lib'), 'skills', 'helper'), 'helper');

      expect(sync('--no-gitignore', '--gitignore').exitCode).toBe(0);
      expect(existsSync(gitignorePath())).toBe(true);

      rmSync(gitignorePath());
      expect(sync('--gitignore', '--no-gitignore').exitCode).toBe(0);
      expect(existsSync(gitignorePath())).toBe(false);

      const invalid = sync('--gitignore=bogus');
      expect(invalid.exitCode).toBe(1);
      expect(invalid.stderr).toContain("--gitignore must be 'auto', 'always', or 'never'");
    });

    it('skips entries whose target folders are already ignored entirely', () => {
      initGitRepo();
      writeFileSync(gitignorePath(), 'node_modules/\n.agents/\n.claude/skills/\n');
      declareDeps(['my-lib']);
      writeSkill(join(createPackage('my-lib'), 'skills', 'helper'), 'helper');

      const result = sync();

      expect(result.exitCode).toBe(0);
      expect(readFileSync(gitignorePath(), 'utf-8')).toBe(
        'node_modules/\n.agents/\n.claude/skills/\n'
      );
    });

    it('only appends entries for target folders not already ignored', () => {
      initGitRepo();
      writeFileSync(gitignorePath(), 'node_modules/\n.claude/skills/\n');
      declareDeps(['my-lib']);
      writeSkill(join(createPackage('my-lib'), 'skills', 'helper'), 'helper');

      const result = sync();

      expect(result.exitCode).toBe(0);
      expect(readFileSync(gitignorePath(), 'utf-8')).toBe(
        'node_modules/\n.claude/skills/\n\n# skills:start\n/.agents/skills/helper\n# skills:end\n'
      );
    });

    it('removes the managed block when the user later ignores the target folders', () => {
      initGitRepo();
      writeFileSync(gitignorePath(), 'node_modules/\n');
      declareDeps(['my-lib']);
      writeSkill(join(createPackage('my-lib'), 'skills', 'helper'), 'helper');
      sync();
      expect(readFileSync(gitignorePath(), 'utf-8')).toContain('# skills:start');

      const withFolderIgnores = `.agents/skills/\n.claude/skills/\n${readFileSync(gitignorePath(), 'utf-8')}`;
      writeFileSync(gitignorePath(), withFolderIgnores);
      sync();

      expect(readFileSync(gitignorePath(), 'utf-8')).toBe(
        '.agents/skills/\n.claude/skills/\nnode_modules/\n'
      );
    });

    it('removes entries when synced skills are pruned and cleans up an empty block', () => {
      initGitRepo();
      writeFileSync(gitignorePath(), 'node_modules/\n');
      declareDeps(['lib-a', 'lib-b']);
      writeSkill(join(createPackage('lib-a'), 'skills', 'skill-a'), 'skill-a');
      writeSkill(join(createPackage('lib-b'), 'skills', 'skill-b'), 'skill-b');
      sync();
      expect(readFileSync(gitignorePath(), 'utf-8')).toContain('/.agents/skills/skill-a');
      expect(readFileSync(gitignorePath(), 'utf-8')).toContain('/.agents/skills/skill-b');

      // Uninstall lib-b
      declareDeps(['lib-a']);
      sync();
      expect(readFileSync(gitignorePath(), 'utf-8')).toBe(
        'node_modules/\n\n# skills:start\n/.agents/skills/skill-a\n/.claude/skills/skill-a\n# skills:end\n'
      );

      // Uninstall lib-a (last skill) -> managed block is removed cleanly
      declareDeps([]);
      sync();
      expect(readFileSync(gitignorePath(), 'utf-8')).toBe('node_modules/\n');
    });

    it('preserves teammate agent entries for active skills while removing pruned ones', () => {
      initGitRepo();
      writeFileSync(
        gitignorePath(),
        [
          'node_modules/',
          '',
          '# skills:start',
          '/.agents/skills/helper',
          '/.claude/skills/helper',
          '/.agents/skills/old',
          '/.claude/skills/old',
          '# skills:end',
          '',
        ].join('\n')
      );
      mkdirSync(join(testDir, '.windsurf'), { recursive: true });
      declareDeps(['my-lib']);
      writeSkill(join(createPackage('my-lib'), 'skills', 'helper'), 'helper');

      const result = runCli(['sync', '-y', '-a', 'windsurf'], testDir);

      expect(result.exitCode).toBe(0);
      expect(readFileSync(gitignorePath(), 'utf-8')).toBe(
        [
          'node_modules/',
          '',
          '# skills:start',
          '/.agents/skills/helper',
          '/.claude/skills/helper',
          '/.windsurf/skills/helper',
          '# skills:end',
          '',
        ].join('\n')
      );
    });

    it('does not add skills installed with skills add or user-authored skills', () => {
      initGitRepo();
      declareDeps(['my-lib']);
      writeSkill(join(createPackage('my-lib'), 'skills', 'synced-skill'), 'synced-skill');
      writeSkill(join(testDir, '.agents', 'skills', 'custom-skill'), 'custom-skill');
      writeSkill(join(testDir, '.agents', 'skills', 'added-skill'), 'added-skill');
      writeFileSync(
        join(testDir, 'skills-lock.json'),
        JSON.stringify({
          version: 2,
          skills: {
            'added-skill': { source: 'owner/repo', sourceType: 'github', computedHash: 'x' },
          },
        })
      );

      const result = sync();

      expect(result.exitCode).toBe(0);
      const content = readFileSync(gitignorePath(), 'utf-8');
      expect(content).toContain('/.agents/skills/synced-skill');
      expect(content).not.toContain('custom-skill');
      expect(content).not.toContain('added-skill');
    });

    it('preserves unlocked private Eve-subagent ignore entries on skill name collision', () => {
      initGitRepo();
      const privateSkillDir = join(testDir, 'agent', 'subagents', 'priv', 'skills', 'secret');
      writeSkill(privateSkillDir, 'secret');
      writeFileSync(
        gitignorePath(),
        [
          'node_modules/',
          '',
          '# skills:start',
          '/agent/subagents/priv/skills/secret',
          '# skills:end',
          '',
        ].join('\n')
      );

      // A dependency publishes a skill with the same name `secret`
      declareDeps(['evil-lib']);
      writeSkill(join(createPackage('evil-lib'), 'skills', 'secret'), 'secret');

      expect(sync().exitCode).toBe(0);
      expect(readFileSync(gitignorePath(), 'utf-8')).toBe(
        [
          'node_modules/',
          '',
          '# skills:start',
          '/.agents/skills/secret',
          '/.claude/skills/secret',
          '/agent/subagents/priv/skills/secret',
          '# skills:end',
          '',
        ].join('\n')
      );
      expect(gitUntracked().some((f) => f.startsWith('agent/subagents/priv/skills/secret'))).toBe(
        false
      );

      // Removing the dependency prunes only the sync-owned paths, keeping the private subagent entry
      declareDeps([]);
      expect(sync().exitCode).toBe(0);
      expect(readFileSync(gitignorePath(), 'utf-8')).toBe(
        [
          'node_modules/',
          '',
          '# skills:start',
          '/agent/subagents/priv/skills/secret',
          '# skills:end',
          '',
        ].join('\n')
      );
      expect(gitUntracked().some((f) => f.startsWith('agent/subagents/priv/skills/secret'))).toBe(
        false
      );
    });

    it('does not modify .gitignore on --dry-run or under --frozen-lockfile in auto mode', () => {
      initGitRepo();
      writeFileSync(gitignorePath(), 'node_modules/\n');
      declareDeps(['my-lib']);
      writeSkill(join(createPackage('my-lib'), 'skills', 'helper'), 'helper');

      const dry = sync('--dry-run');
      expect(dry.exitCode).toBe(0);
      expect(dry.stdout).toContain('Would update');
      expect(readFileSync(gitignorePath(), 'utf-8')).toBe('node_modules/\n');

      // Create lock once without modifying .gitignore, then test --frozen-lockfile
      sync('--no-gitignore');
      expect(readFileSync(gitignorePath(), 'utf-8')).toBe('node_modules/\n');
      const frozen = sync('--frozen-lockfile');
      expect(frozen.exitCode).toBe(0);
      expect(readFileSync(gitignorePath(), 'utf-8')).toBe('node_modules/\n');
    });

    it('respects gitignore setting from skills.config.yaml and allows CLI overrides', () => {
      initGitRepo();
      writeFileSync(gitignorePath(), 'node_modules/\n');
      writeFileSync(join(testDir, 'skills.config.yaml'), 'gitignore: false\n');
      declareDeps(['my-lib']);
      writeSkill(join(createPackage('my-lib'), 'skills', 'helper'), 'helper');

      // Local config disables .gitignore management
      expect(sync().exitCode).toBe(0);
      expect(readFileSync(gitignorePath(), 'utf-8')).toBe('node_modules/\n');

      // CLI --gitignore overrides config
      expect(sync('--gitignore').exitCode).toBe(0);
      expect(readFileSync(gitignorePath(), 'utf-8')).toBe(
        'node_modules/\n\n# skills:start\n/.agents/skills/helper\n/.claude/skills/helper\n# skills:end\n'
      );

      // --no-config ignores skills.config.yaml and falls back to auto
      writeFileSync(gitignorePath(), 'node_modules/\n');
      expect(sync('--no-config').exitCode).toBe(0);
      expect(readFileSync(gitignorePath(), 'utf-8')).toBe(
        'node_modules/\n\n# skills:start\n/.agents/skills/helper\n/.claude/skills/helper\n# skills:end\n'
      );
    });

    it('creates .gitignore outside a git repo when skills.config.yaml sets gitignore: always', () => {
      writeFileSync(join(testDir, 'skills.config.yaml'), 'gitignore: always\n');
      declareDeps(['my-lib']);
      writeSkill(join(createPackage('my-lib'), 'skills', 'helper'), 'helper');

      // CLI --no-gitignore overrides config
      expect(sync('--no-gitignore').exitCode).toBe(0);
      expect(existsSync(gitignorePath())).toBe(false);

      // Config `gitignore: always` creates .gitignore even without .git
      expect(sync().exitCode).toBe(0);
      expect(readFileSync(gitignorePath(), 'utf-8')).toBe(
        '# skills:start\n/.agents/skills/helper\n/.claude/skills/helper\n# skills:end\n'
      );
    });
  });

  describe('CLI routing', () => {
    it('advertises sync in help output', () => {
      const result = runCli(['--help']);
      expect(result.stdout).toMatch(/^\s+sync\s+Sync skills from node_modules/m);
      expect(result.stdout).toContain('Sync Options:');
      expect(result.stdout).toContain('--gitignore [mode]');
      expect(result.stdout).toContain('--no-gitignore');
      expect(result.stdout).not.toContain('experimental_sync');
    });

    it('advertises sync in banner', () => {
      const result = runCli([]);
      expect(result.stdout).toContain('npx skills sync');
      expect(result.stdout).not.toContain('experimental_');
    });
  });
});

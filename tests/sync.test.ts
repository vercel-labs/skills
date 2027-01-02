import { execFileSync } from 'child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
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
import { computeLegacySkillFolderHash } from '../src/lock/local.ts';
import { runCli } from '../src/utils/test-utils.ts';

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

  describe('configured agents', () => {
    const codexOnly = 'include: [codex]';

    function sync(agents: string, flags: string[] = []) {
      declareDeps(['lib']);
      writeSkill(join(createPackage('lib'), 'skills', 'demo'), 'demo');
      writeFileSync(join(testDir, 'skills.config.yaml'), `agents: {${agents}}\n`);

      const result = runCli(['sync', ...flags], testDir, { AI_AGENT: 'codex' });
      expect(result.stdout).toContain('demo from lib');
      expect(result.stdout).toContain('Agent detected');
      return result;
    }

    it.each([
      { name: 'the allowed host', agents: codexOnly },
      { name: 'an excluded universal agent', agents: 'exclude: [cursor]' },
    ])('syncs with $name', ({ agents }) => {
      const result = sync(agents);

      expect(result.exitCode, result.stdout).toBe(0);
      expect(readFileSync(join(testDir, '.agents', 'skills', 'demo', 'SKILL.md'), 'utf-8')).toBe(
        skillMd('demo')
      );
      const lock = JSON.parse(readFileSync(join(testDir, 'skills-lock.json'), 'utf-8'));
      expect(lock.skills.demo).toMatchObject({
        source: 'lib',
        sourceType: 'node_modules',
        version: '1.0.0',
        skillPath: 'skills/demo/SKILL.md',
      });
    });

    it.each([
      {
        name: 'rejects an explicit disallowed agent',
        agents: codexOnly,
        flags: ['-y', '-a', 'claude-code'],
        code: 'SKILLS_AGENT_NOT_ALLOWED',
      },
      {
        name: 'does not fall back to defaults when all host candidates are filtered out',
        agents: 'include: [claude-code], default: [claude-code]',
        flags: [],
        code: 'SKILLS_NO_TARGET_AGENTS',
      },
    ])('$name', ({ agents, flags, code }) => {
      const result = sync(agents, flags);

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain(code);
      for (const path of ['.agents', '.claude', 'skills-lock.json']) {
        expect(existsSync(join(testDir, path))).toBe(false);
      }
    });
  });

  describe('root package.json', () => {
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

    it('rejects unreadable or non-object root package.json', () => {
      const manifest = join(realpathSync(testDir), 'package.json');
      const cases: Array<{ setup: () => void; reason: string; forbidden?: string[] }> = [
        { setup: () => mkdirSync(manifest), reason: 'EISDIR' },
        {
          setup: () => symlinkSync(join(testDir, 'missing'), manifest, 'junction'),
          reason: 'ENOENT',
        },
        { setup: () => writeFileSync(manifest, 'null'), reason: 'expected a JSON object' },
        { setup: () => writeFileSync(manifest, '[]'), reason: 'expected a JSON object' },
        {
          setup: () => writeFileSync(manifest, 'MALFORMED_SECRET_PREFIX=123'),
          reason: 'invalid JSON',
          forbidden: ['MALFORMED_SECRET_PREFIX'],
        },
      ];

      for (const { setup, reason, forbidden } of cases) {
        rmSync(manifest, { recursive: true, force: true });
        setup();

        const result = runCli(['sync', '-y'], testDir);

        expect(result.exitCode).toBe(1);
        expect(result.stdout).toContain('SKILLS_INVALID_PACKAGE_JSON');
        expect(result.stdout).toContain(manifest);
        expect(result.stdout).toContain(reason);
        for (const secret of forbidden ?? []) {
          expect(result.stdout).not.toContain(secret);
          expect(result.stderr).not.toContain(secret);
        }
      }
    });
  });

  describe('--frozen-lockfile', () => {
    const lockPath = () => join(testDir, 'skills-lock.json');
    const sync = (...flags: string[]) =>
      runCli(['sync', '-y', '-a', 'claude-code', ...flags], testDir);
    const installed = (name: string) => existsSync(join(testDir, '.agents', 'skills', name));

    it('fails when a packaged skill is not in the lock', () => {
      declareDeps(['my-pkg']);
      writeSkill(join(createPackage('my-pkg'), 'skills', 'helper'), 'helper');

      const result = sync('--frozen-lockfile');

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('helper is not in skills-lock.json');
      expect(installed('helper')).toBe(false);
      expect(existsSync(lockPath())).toBe(false);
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

      it('rejects a packaged skill changed after the v1 lock was written', async () => {
        const { skillDir, lock } = await v1Project();
        writeFileSync(join(skillDir, 'SKILL.md'), skillMd('helper', 'tampered'));

        const result = sync('--frozen-lockfile');

        expect(result.exitCode).toBe(1);
        expect(result.stdout).toContain('helper has no content hash');
        expect(readFileSync(lockPath(), 'utf-8')).toBe(lock);
      });
    });
  });

  describe('linking', () => {
    const sync = () => runCli(['sync', '-y', '-a', 'claude-code'], testDir);
    const canonical = (name: string) => join(testDir, '.agents', 'skills', name);

    it('creates a named agent directory with --copy', () => {
      declareDeps(['my-lib']);
      writeSkill(join(createPackage('my-lib'), 'skills', 'trae-copy'), 'trae-copy');

      runCli(['sync', '-y', '-a', 'trae', '--copy'], testDir);

      expect(existsSync(join(testDir, '.trae', 'skills', 'trae-copy', 'SKILL.md'))).toBe(true);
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
  });

  describe('conflicts', () => {
    const sync = () => runCli(['sync', '-y', '-a', 'claude-code'], testDir);
    const canonical = (name: string) => join(testDir, '.agents', 'skills', name);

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

    it('preserves synced files when root package.json becomes invalid', () => {
      declareDeps(['my-lib']);
      const source = join(createPackage('my-lib'), 'skills', 'helper');
      writeSkill(source, 'helper');
      const gitignore = join(testDir, '.gitignore');
      writeFileSync(gitignore, 'node_modules/\n');

      expect(sync('--copy', '--no-remote', '--no-frozen-lockfile').exitCode).toBe(0);
      const files = [
        join(canonical('helper'), 'SKILL.md'),
        join(testDir, '.claude', 'skills', 'helper', 'SKILL.md'),
        join(source, 'SKILL.md'),
        join(testDir, 'skills-lock.json'),
        gitignore,
      ];
      const snapshot = () =>
        files.map((file) => (existsSync(file) ? readFileSync(file, 'utf-8') : null));
      expect(readLock().skills.helper.sourceType).toBe('node_modules');
      expect(readFileSync(gitignore, 'utf-8')).toContain('/.claude/skills/helper');
      const before = snapshot();

      const manifest = join(realpathSync(testDir), 'package.json');
      writeFileSync(manifest, 'MALFORMED_SECRET_PREFIX={"dependencies":');

      const malformed = sync('--copy', '--no-remote', '--gitignore', '--no-frozen-lockfile');

      expect(malformed.exitCode).toBe(1);
      expect(malformed.stdout).toContain('SKILLS_INVALID_PACKAGE_JSON');
      expect(malformed.stdout).toContain(manifest);
      expect(malformed.stdout).toContain('invalid JSON');
      expect(malformed.stdout).not.toContain('MALFORMED_SECRET_PREFIX');
      expect(malformed.stderr).not.toContain('MALFORMED_SECRET_PREFIX');
      expect(malformed.stdout).not.toMatch(/No skills found|no longer provided|Would remove/);
      expect(snapshot()).toEqual(before);

      const externalDir = join(
        tmpdir(),
        `skills-sync-external-${Date.now()}-${Math.random().toString(36).slice(2)}`
      );
      mkdirSync(externalDir, { recursive: true });
      try {
        const secretFile = join(externalDir, 'secret.env');
        writeFileSync(secretFile, 'SECRET_SYNC_TOKEN=super-secret-value\n');
        rmSync(manifest, { force: true });
        symlinkSync(secretFile, manifest);

        const symlinked = sync('--copy', '--no-remote', '--gitignore', '--no-frozen-lockfile');

        expect(symlinked.exitCode).toBe(1);
        expect(symlinked.stdout).toContain('SKILLS_INVALID_PACKAGE_JSON');
        expect(symlinked.stdout).toContain(manifest);
        expect(symlinked.stdout).toContain('symlink target is outside the project directory');
        expect(symlinked.stdout).not.toContain('SECRET_SYNC_TOKEN');
        expect(symlinked.stdout).not.toContain('super-secret-value');
        expect(symlinked.stderr).not.toContain('SECRET_SYNC_TOKEN');
        expect(symlinked.stderr).not.toContain('super-secret-value');
        expect(symlinked.stdout).not.toMatch(/No skills found|no longer provided|Would remove/);
        expect(snapshot()).toEqual(before);
      } finally {
        rmSync(externalDir, { recursive: true, force: true });
      }
    });

    it('keeps synced skills when a dependency or workspace package.json becomes invalid', () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({
          name: 'root',
          workspaces: ['packages/*'],
          dependencies: { 'dep-a': '*' },
        })
      );
      const depA = createPackage('dep-a');
      writeSkill(join(depA, 'skills', 'dep-skill'), 'dep-skill');

      const workspace = join(testDir, 'packages', 'app');
      mkdirSync(workspace, { recursive: true });
      const wsManifest = join(workspace, 'package.json');
      const validWsManifest = JSON.stringify({ name: 'app', dependencies: { 'dep-b': '*' } });
      writeFileSync(wsManifest, validWsManifest);
      const depB = join(workspace, 'node_modules', 'dep-b');
      mkdirSync(depB, { recursive: true });
      writeFileSync(
        join(depB, 'package.json'),
        JSON.stringify({ name: 'dep-b', version: '1.0.0' })
      );
      writeSkill(join(depB, 'skills', 'ws-skill'), 'ws-skill');

      expect(sync('--recursive', '--copy', '--no-remote').exitCode).toBe(0);
      expect(readLock().skills['dep-skill'].source).toBe('dep-a');
      expect(readLock().skills['ws-skill'].source).toBe('dep-b');

      // Broken dependency manifest: warns without leaking content and skips cleanup
      const depManifest = join(depA, 'package.json');
      writeFileSync(depManifest, 'MALFORMED_DEP_SECRET={"name":"dep-a"');
      const depResult = sync('--recursive', '--copy', '--no-remote');
      expect(depResult.exitCode).toBe(0);
      expect(depResult.stdout).toContain('SKILLS_INVALID_PACKAGE_JSON');
      expect(depResult.stdout).toContain(depManifest);
      expect(depResult.stdout).toContain('invalid JSON');
      expect(depResult.stdout).not.toContain('MALFORMED_DEP_SECRET');
      expect(depResult.stderr).not.toContain('MALFORMED_DEP_SECRET');
      expect(depResult.stdout).not.toMatch(/no longer provided|Would remove/);
      expect(existsSync(join(testDir, '.claude', 'skills', 'dep-skill', 'SKILL.md'))).toBe(true);
      expect(readLock().skills['dep-skill'].source).toBe('dep-a');

      // Restore dependency manifest and break workspace manifest: warns and keeps workspace skills
      writeFileSync(depManifest, JSON.stringify({ name: 'dep-a', version: '1.0.0' }));
      writeFileSync(wsManifest, '{"name":"app","depend');
      const wsResult = sync('--recursive', '--copy', '--no-remote');
      expect(wsResult.exitCode).toBe(0);
      expect(wsResult.stdout).toContain('SKILLS_INVALID_PACKAGE_JSON');
      expect(wsResult.stdout).toContain(wsManifest);
      expect(wsResult.stdout).toContain('invalid JSON');
      expect(wsResult.stdout).not.toMatch(/no longer provided|Would remove/);
      expect(existsSync(join(testDir, '.claude', 'skills', 'ws-skill', 'SKILL.md'))).toBe(true);
      expect(readLock().skills['ws-skill'].source).toBe('dep-b');

      // Once manifests are repaired, cleanup resumes normally
      writeFileSync(wsManifest, validWsManifest);
      rmSync(join(depA, 'skills'), { recursive: true });
      expect(sync('--recursive', '--copy', '--no-remote').exitCode).toBe(0);
      expect(existsSync(join(testDir, '.claude', 'skills', 'dep-skill'))).toBe(false);
      expect(readLock().skills['dep-skill']).toBeUndefined();
      expect(readLock().skills['ws-skill'].source).toBe('dep-b');
    });

    it('removes an unmodified copy sync made in data/skills/<name>', () => {
      syncThenRemoveDependency('-a', 'astrbot', '--copy');
      expect(lstatSync(join(testDir, 'data', 'skills', 'gone')).isDirectory()).toBe(true);

      sync();

      expect(existsSync(join(testDir, 'data', 'skills', 'gone'))).toBe(false);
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

    it('installs devSkills from the project only, alongside shared skills', () => {
      writePackageJson(testDir, {
        skills: ['npm:shared'],
        devSkills: ['npm:local'],
        dependencies: { pack: '*' },
      });
      writePackageJson(join(testDir, 'node_modules', 'pack'), {
        name: 'pack',
        skills: ['npm:published'],
        devSkills: ['npm:private-tool'],
      });

      for (const name of ['shared', 'local', 'published', 'private-tool']) {
        writeSkill(join(createPackage(name), 'skills', name), name);
      }

      expect(sync().exitCode).toBe(0);
      expect(Object.keys(readLock().skills).sort()).toEqual(['local', 'published', 'shared']);
      expect(installed('local')).toBe(true);
      expect(installed('private-tool')).toBe(false);

      const before = readLock();
      rmSync(join(testDir, 'node_modules', 'local'), { recursive: true });
      const result = sync('--frozen-lockfile');
      expect(readLock()).toEqual(before);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('cannot resolve "npm:local"');
      expect(installed('shared')).toBe(true);
    });

    it('rejects invalid devSkills before removing previously synced skills', () => {
      writePackageJson(testDir, { devSkills: ['npm:local'] });
      writeSkill(join(createPackage('local'), 'skills', 'local'), 'local');
      expect(sync().exitCode).toBe(0);
      expect(installed('local')).toBe(true);

      writePackageJson(testDir, { devSkills: 'npm:local' });
      const result = sync();
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('devSkills');
      expect(installed('local')).toBe(true);
      expect(readLock().skills.local).toBeDefined();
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

    it('ignores a dependency whose "skills" key is not an array', () => {
      declareProject(['odd-lib'], undefined);
      createPack(join(testDir, 'node_modules', 'odd-lib'), 'odd-lib', { something: 'else' });

      const result = sync();

      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain('odd-lib:');
    });
  });

  describe('remote skills field entries', () => {
    const sync = (...flags: string[]) =>
      runCli(['sync', '-y', '-a', 'claude-code', ...flags], testDir);
    const canonical = (name: string) => join(testDir, '.agents', 'skills', name);
    const readLock = () => JSON.parse(readFileSync(join(testDir, 'skills-lock.json'), 'utf-8'));

    /** A local git repository with one skills/<name> folder per name; returns its file:// URL. */
    function createSkillsRepo(dirName: string, names: string[], tag?: string): string {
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

      if (tag) git('tag', tag);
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

    it('rejects conflicting refs across fields and workspaces before cleanup', () => {
      const source = createSkillsRepo('repo', ['remote-a', 'remote-b'], 'v1');
      const pinned = { source, skills: ['remote-a'], ref: 'v1' };
      const latest = { source, skills: ['Remote A'] };
      const writeRoot = (fields: object) =>
        writeFileSync(join(testDir, 'package.json'), JSON.stringify(fields));

      writeRoot({ skills: [pinned], devSkills: [{ source, skills: ['remote-b'] }] });
      expect(sync().exitCode).toBe(0);
      const before = readLock();
      expect(Object.keys(before.skills).sort()).toEqual(['remote-a', 'remote-b']);

      const expectConflict = (...flags: string[]) => {
        const result = sync(...flags);
        expect(result.exitCode).toBe(1);
        expect(result.stdout).toContain('different refs');
        expect(readLock()).toEqual(before);
        expect(existsSync(join(canonical('remote-b'), 'SKILL.md'))).toBe(true);
      };

      writeRoot({ skills: [pinned, latest] });
      expectConflict();
      writeRoot({ skills: [pinned], devSkills: [latest] });
      expectConflict();

      writeSkill(join(createPackage('local'), 'skills', 'remote-a'), 'remote-a');
      writeRoot({ skills: [pinned], devSkills: ['npm:local', latest] });
      expectConflict();

      const app = join(testDir, 'packages', 'app');
      mkdirSync(app, { recursive: true });
      writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'app', skills: [pinned] }));
      writeRoot({ workspaces: ['packages/*'], devSkills: [latest] });
      expectConflict('--recursive');
      expect(sync('--recursive', '--exclude', 'app').exitCode).toBe(0);
      expect(Object.keys(readLock().skills)).toEqual(['remote-a']);

      writeFileSync(
        join(app, 'package.json'),
        JSON.stringify({ name: 'app', skills: [{ source, ref: 'v1' }] })
      );
      writeRoot({ workspaces: ['packages/*'], devSkills: [{ source }] });
      const separate = () => sync('--recursive', '--include', '.#remote-a', 'app#remote-b');
      expect(separate().exitCode).toBe(0);
      const filtered = readLock();
      const file = join(canonical('remote-b'), 'SKILL.md');
      const edited = skillMd('remote-b') + 'local edit';
      writeFileSync(file, edited);
      expect(separate().exitCode).toBe(0);
      expect(readFileSync(file, 'utf8')).toBe(edited);
      expect(readLock()).toEqual(filtered);
      for (const mode of ['--no-frozen-lockfile', '--frozen-lockfile']) {
        const unfiltered = sync('--recursive', mode);
        expect(unfiltered.exitCode).toBe(1);
        expect(unfiltered.stdout).toContain('different refs');
        expect(readLock()).toEqual(filtered);
      }
      expect(Object.keys(readLock().skills).sort()).toEqual(['remote-a', 'remote-b']);
    });

    it('preserves local edits when devSkills adds a skill from the same ref', () => {
      const source = createSkillsRepo('repo', ['alpha', 'beta']);
      const skills = [{ source, skills: ['alpha'] }];
      declareProject([], skills);
      expect(sync().exitCode).toBe(0);
      const file = join(canonical('alpha'), 'SKILL.md');
      const edited = skillMd('alpha') + 'local edit';
      writeFileSync(file, edited);

      const devSkills = [{ source, skills: ['alpha', 'beta'] }];
      writeFileSync(join(testDir, 'package.json'), JSON.stringify({ skills, devSkills }));
      expect(sync().exitCode).toBe(0);
      expect(readFileSync(file, 'utf8')).toBe(edited);
      expect(existsSync(join(canonical('beta'), 'SKILL.md'))).toBe(true);
    });

    it('keeps cached skills scoped to their Git subpath when changing refs', () => {
      const repo = createSkillsRepo('repo', ['alpha', 'beta'], 'v1');
      execFileSync('git', ['tag', 'v2'], { cwd: new URL(repo) });
      const url = 'https://gitlab.com/test-owner/test-pack';
      const env = {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'url.' + repo + '.insteadOf',
        GIT_CONFIG_VALUE_0: url + '.git',
        GIT_ALLOW_PROTOCOL: 'file',
      };
      const install = (ref: string) => {
        declareProject(
          [],
          [url + '/-/tree/v1/skills/alpha', url + '/-/tree/' + ref + '/skills/beta']
        );
        return runCli(['sync', '-y', '-a', 'universal'], testDir, env);
      };
      expect(install('v1').exitCode).toBe(0);
      const moved = install('v2');
      expect(moved.exitCode, moved.stdout).toBe(0);
      expect(readLock().skills.alpha.ref).toBe('v1');
      expect(readLock().skills.beta.ref).toBe('v2');
    });

    it('restores each locked commit when checking a whole pack against another ref', () => {
      const source = createSkillsRepo('repo', ['alpha', 'beta', 'gamma'], 'v1');
      const gamma = { source, ref: 'v1', skills: ['gamma'] };
      const alpha = { source, skills: ['alpha'] };
      declareProject([], [alpha, gamma]);
      expect(sync().exitCode).toBe(0);
      const original = readFileSync(join(canonical('alpha'), 'SKILL.md'), 'utf8');

      const repo = new URL(source);
      for (const name of ['alpha', 'beta']) {
        writeFileSync(new URL(`${source}/skills/${name}/SKILL.md`), skillMd(name) + 'changed');
      }
      rmSync(new URL(`${source}/skills/gamma`), { recursive: true });
      execFileSync(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'update'],
        { cwd: repo }
      );
      declareProject([], [alpha, { source, skills: ['beta'] }, gamma]);
      expect(sync().exitCode).toBe(0);
      const lock = readLock();
      rmSync(join(testDir, '.agents'), { recursive: true });

      declarePack([gamma]);
      declareProject(['my-pack'], [source]);
      expect(sync('--frozen-lockfile').exitCode).toBe(0);
      expect(readFileSync(join(canonical('alpha'), 'SKILL.md'), 'utf8')).toBe(original);
      expect(readFileSync(join(canonical('beta'), 'SKILL.md'), 'utf8')).toContain('changed');
      expect(existsSync(join(canonical('gamma'), 'SKILL.md'))).toBe(true);
      expect(readLock()).toEqual(lock);

      const edited = original + 'local edit';
      writeFileSync(join(canonical('alpha'), 'SKILL.md'), edited);
      for (const flag of ['--frozen-lockfile', '--no-frozen-lockfile']) {
        rmSync(canonical('beta'), { recursive: true });
        const result = sync(flag);
        expect(result.exitCode, result.stdout).toBe(0);
        expect(readFileSync(join(canonical('alpha'), 'SKILL.md'), 'utf8')).toBe(edited);
        expect(existsSync(join(canonical('beta'), 'SKILL.md'))).toBe(true);
        expect(readLock()).toEqual(lock);
      }
    });

    describe('restoring sync ownership', () => {
      const source = 'https://example.test/owner/example.git';

      function setup(names: string[]) {
        const repo = createSkillsRepo('repo', names);
        const run = (cwd: string, ...args: string[]) => {
          const result = runCli([...args, '-a', 'codex'], cwd, {
            GIT_CONFIG_COUNT: '1',
            GIT_CONFIG_KEY_0: `url.${repo}.insteadOf`,
            GIT_CONFIG_VALUE_0: source,
          });
          expect(result.exitCode, result.stdout + result.stderr).toBe(0);
        };

        function restore(flag: string) {
          const cwd = flag === '--force' ? testDir : join(testDir, flag);
          if (cwd !== testDir) {
            mkdirSync(cwd);
            for (const file of ['package.json', 'skills-lock.json', 'node_modules']) {
              const path = join(testDir, file);
              if (existsSync(path)) cpSync(path, join(cwd, file), { recursive: true });
            }
          }
          const skills = () =>
            JSON.parse(readFileSync(join(cwd, 'skills-lock.json'), 'utf8')).skills;
          const hasSkill = (name: string) =>
            existsSync(join(cwd, '.agents', 'skills', name, 'SKILL.md'));
          const initial = readLock().skills;
          expect(skills()).toEqual(initial);
          for (const name of Object.keys(initial)) expect(hasSkill(name)).toBe(flag === '--force');
          run(cwd, 'install', flag);
          for (const name of Object.keys(initial)) expect(hasSkill(name)).toBe(true);
          expect.soft(skills(), flag).toEqual(initial);
          return { cwd, skills, hasSkill };
        }
        return { run, restore };
      }

      it('removes a restored root skill when its declaration is withdrawn', () => {
        const { run, restore } = setup(['demo']);
        writeFileSync(
          join(testDir, 'package.json'),
          JSON.stringify({ name: 'app', skills: [source] })
        );
        run(testDir, 'sync', '-y');
        expect(readLock().skills.demo).toMatchObject({
          via: '.',
          commit: expect.stringMatching(/^[a-f0-9]{40}$/),
          computedHash: expect.any(String),
        });

        for (const flag of ['--no-frozen-lockfile', '--frozen-lockfile']) {
          const { cwd, skills, hasSkill } = restore(flag);
          writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'app' }));
          run(cwd, 'sync', '-y');
          expect.soft(hasSkill('demo'), flag).toBe(false);
          expect.soft(skills(), flag).toEqual({});
        }
      });

      it('keeps separate owners and manual installs from the same commit', () => {
        const { run, restore } = setup(['alpha', 'beta', 'manual']);
        declareDeps(['pack-a', 'pack-b']);
        for (const [name, skill] of [
          ['pack-a', 'alpha'],
          ['pack-b', 'beta'],
        ] as const) {
          writeFileSync(
            join(createPackage(name), 'package.json'),
            JSON.stringify({ name, skills: [{ source, skills: [skill] }] })
          );
        }
        run(testDir, 'sync', '-y');
        run(testDir, 'add', source, '--skill', 'manual', '-p', '-y');
        const { alpha, beta, manual } = readLock().skills;
        expect(alpha.via).toBe('pack-a');
        expect(beta.via).toBe('pack-b');
        expect(manual).not.toHaveProperty('via');
        expect(alpha.commit).toMatch(/^[a-f0-9]{40}$/);
        expect(beta.commit).toBe(alpha.commit);
        expect(manual.commit).toBe(alpha.commit);

        for (const flag of ['--no-frozen-lockfile', '--frozen-lockfile', '--force']) {
          const { cwd, skills, hasSkill } = restore(flag);
          writeFileSync(
            join(cwd, 'node_modules', 'pack-a', 'package.json'),
            JSON.stringify({ name: 'pack-a' })
          );
          run(cwd, 'sync', '-y');
          expect.soft(hasSkill('alpha'), flag).toBe(false);
          expect.soft(hasSkill('beta'), flag).toBe(true);
          expect.soft(hasSkill('manual'), flag).toBe(true);
          expect.soft(skills(), flag).toEqual({ beta, manual });
        }
      });
    });

    it('restores missing skills without replacing cached siblings', () => {
      const repo = createSkillsRepo('repo', ['remote-a', 'remote-b']);
      for (const declaration of [repo, { source: repo, skills: ['remote-a', 'remote-b'] }]) {
        rmSync(join(testDir, '.agents'), { recursive: true, force: true });
        rmSync(join(testDir, '.claude'), { recursive: true, force: true });
        rmSync(join(testDir, 'skills-lock.json'), { force: true });

        declareProject([], [declaration]);
        expect(sync().exitCode).toBe(0);
        const lock = readLock();
        const kept = join(canonical('remote-a'), 'SKILL.md');
        writeFileSync(kept, skillMd('remote-a', 'local edit'));

        for (const flag of ['--frozen-lockfile', '--no-frozen-lockfile']) {
          rmSync(canonical('remote-b'), { recursive: true });
          const result = sync(flag);
          expect(result.exitCode).toBe(0);
          expect(existsSync(join(canonical('remote-b'), 'SKILL.md'))).toBe(true);
          expect(readFileSync(kept, 'utf-8')).toContain('local edit');
          expect(readLock()).toEqual(lock);
        }
      }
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

    it('--no-remote neither installs nor removes remote skills', () => {
      const repo = createSkillsRepo('repo', ['remote-a', 'remote-b']);
      declareProject([], [{ source: repo, skills: ['remote-a'] }]);
      sync();

      declareProject([], [{ source: repo, skills: ['remote-b'] }]);
      sync('--no-remote');

      expect(existsSync(canonical('remote-a'))).toBe(true);
      expect(existsSync(canonical('remote-b'))).toBe(false);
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

    it('copies remote skills with --copy and config.mode without recording installMode', () => {
      const repo = createSkillsRepo('repo', ['remote-a']);
      declareProject([], [repo]);

      expect(sync('--copy').exitCode).toBe(0);
      expect(lstatSync(join(testDir, '.claude', 'skills', 'remote-a')).isDirectory()).toBe(true);
      expect(readLock().skills['remote-a'].installMode).toBeUndefined();

      writeFileSync(join(testDir, 'skills.config.yaml'), 'mode: copy\n');
      expect(runCli(['sync', '-y', '-a', 'trae'], testDir).exitCode).toBe(0);
      expect(lstatSync(join(testDir, '.trae', 'skills', 'remote-a')).isDirectory()).toBe(true);
      expect(readLock().skills['remote-a'].installMode).toBeUndefined();
    });
  });

  describe('--recursive', () => {
    const sync = (...flags: string[]) =>
      runCli(['sync', '-y', '-a', 'claude-code', ...flags], testDir);
    const installed = (name: string) => existsSync(join(testDir, '.agents', 'skills', name));

    function writeJson(path: string, data: Record<string, unknown>): void {
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, JSON.stringify(data));
    }

    /** A package at `dir` that ships one skill. */
    function createSkillPackage(dir: string, name: string, skill: string): void {
      writeJson(join(dir, 'package.json'), { name, version: '1.0.0' });
      writeSkill(join(dir, 'skills', skill), skill);
    }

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
      writeFileSync(join(badWorkspace, 'package.json'), '[]');

      const result = sync('--recursive');

      expect(result.exitCode).toBe(0);
      expect(installed('skill-a')).toBe(true);
      expect(installed('broken')).toBe(false);
    });

    function syncWorkspace() {
      const manifest = join(testDir, 'packages', 'app', 'package.json');
      const pkg = join(testDir, 'node_modules', 'demo-pack');
      const link = join(testDir, '.agents', 'skills', 'demo');
      const lock = () => readFileSync(join(testDir, 'skills-lock.json'), 'utf-8');
      writeJson(join(testDir, 'package.json'), { workspaces: ['packages/*'] });
      writeJson(manifest, { dependencies: { 'demo-pack': '1.0.0' } });
      createSkillPackage(pkg, 'demo-pack', 'demo');
      expect(runCli(['sync', '-r', '-y', '-a', 'codex'], testDir).exitCode).toBe(0);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      return { manifest, pkg, link, lock, original: lock() };
    }

    it('restores only locked workspace skills during install', () => {
      const { pkg, link, lock, original } = syncWorkspace();
      const source = join(pkg, 'skills', 'demo');
      writeJson(join(testDir, 'packages', 'other', 'package.json'), {
        dependencies: { 'other-pack': '*' },
      });
      const other = join(testDir, 'node_modules', 'other-pack');
      createSkillPackage(other, 'other-pack', 'extra');
      writeSkill(join(other, 'skills', 'demo'), 'demo');
      writeSkill(join(pkg, 'skills', 'new'), 'new');

      expect(runCli(['install'], testDir).exitCode).toBe(0);
      expect(realpathSync(link)).toBe(realpathSync(source));
      expect(installed('extra')).toBe(false);
      expect(installed('new')).toBe(false);
      expect(lock()).toBe(original);

      rmSync(link);
      expect(runCli(['install', '--frozen-lockfile'], testDir).exitCode).toBe(0);
      expect(realpathSync(link)).toBe(realpathSync(source));
      expect(lock()).toBe(original);
      expect(readFileSync(join(source, 'SKILL.md'), 'utf-8')).toBe(skillMd('demo'));
    });

    it('fails frozen restore when the workspace provider is ambiguous or unreadable', () => {
      const { manifest, link, lock, original } = syncWorkspace();
      const other = join(testDir, 'packages', 'other');
      writeJson(join(other, 'package.json'), { dependencies: { 'demo-pack': '1.0.0' } });
      createSkillPackage(join(other, 'node_modules', 'demo-pack'), 'demo-pack', 'demo');
      rmSync(link);

      const result = runCli(['install', '--frozen-lockfile'], testDir);
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('demo is provided by multiple workspace copies');
      expect(installed('demo')).toBe(false);
      expect(lock()).toBe(original);

      rmSync(other, { recursive: true });
      writeFileSync(manifest, '{');
      const invalid = runCli(['install', '--frozen-lockfile'], testDir);
      expect(invalid.exitCode).toBe(1);
      expect(invalid.stdout).toContain('SKILLS_INVALID_PACKAGE_JSON');
      expect(installed('demo')).toBe(false);
      expect(lock()).toBe(original);
    });

    it('keeps a missing workspace dependency but prunes a withdrawn declaration', () => {
      const { manifest, pkg, link, lock, original } = syncWorkspace();
      rmSync(pkg, { recursive: true });
      const missing = runCli(['install'], testDir);
      expect(missing.exitCode).toBe(1);
      expect(missing.stdout).toContain('cannot resolve "npm:demo-pack"');
      expect(missing.stdout).toContain('retry `skills install`');
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(lock()).toBe(original);

      createSkillPackage(pkg, 'demo-pack', 'demo');
      writeJson(manifest, {});
      expect(runCli(['install', '--frozen-lockfile'], testDir).exitCode).toBe(1);
      expect(lock()).toBe(original);
      expect(installed('demo')).toBe(true);
      expect(runCli(['install'], testDir).exitCode).toBe(0);
      expect(installed('demo')).toBe(false);
      expect(JSON.parse(lock()).skills).toEqual({});
    });

    it('reads dependencies only from included pnpm workspace packages', () => {
      writeJson(join(testDir, 'package.json'), { name: 'root' });
      writeFileSync(
        join(testDir, 'pnpm-workspace.yaml'),
        "packages: ['apps/*', '!apps/old', '!./apps/legacy', '!apps/unused/', '!**/test/**']\n"
      );
      const apps = ['web', 'old', 'legacy', 'unused', 'test'];
      for (const app of apps) {
        const dir = join(testDir, 'apps', app);
        const dep = `lib-${app}`;
        writeJson(join(dir, 'package.json'), { name: app, dependencies: { [dep]: '*' } });
        createSkillPackage(join(dir, 'node_modules', dep), dep, app);
      }

      expect(sync('-r').exitCode).toBe(0);
      expect(apps.filter(installed)).toEqual(['web']);
    });

    it('syncs and restores a pnpm workspace skill when another app lacks the optional package', () => {
      writeJson(join(testDir, 'package.json'), { name: 'root' });
      writeFileSync(
        join(testDir, 'pnpm-workspace.yaml'),
        "packages:\n  - 'apps/*'\n  - '!apps/legacy'\n"
      );
      writeJson(join(testDir, 'apps', 'cli', 'package.json'), {
        optionalDependencies: { 'lib-b': '*' },
      });
      writeJson(join(testDir, 'apps', 'web', 'package.json'), {
        name: 'web',
        dependencies: { 'lib-b': '*' },
      });
      const lib = join(testDir, 'apps', 'web', 'node_modules', 'lib-b');
      createSkillPackage(lib, 'lib-b', 'skill-b');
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

      const link = join(testDir, '.agents', 'skills', 'skill-b');
      rmSync(link);
      const restored = runCli(['install', '--frozen-lockfile'], testDir);
      expect(restored.exitCode, restored.stdout).toBe(0);
      expect(realpathSync(link)).toBe(realpathSync(join(lib, 'skills', 'skill-b')));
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

    it('--gitignore and --gitignore=always create .gitignore outside a git repo', () => {
      declareDeps(['my-lib']);
      writeSkill(join(createPackage('my-lib'), 'skills', 'helper'), 'helper');

      const result = sync('--gitignore');

      expect(result.exitCode).toBe(0);
      expect(readFileSync(gitignorePath(), 'utf-8')).toBe(
        '# skills:start\n/.agents/skills/helper\n/.claude/skills/helper\n# skills:end\n'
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
  });

  describe('CLI routing', () => {
    it('advertises sync in banner', () => {
      const result = runCli([]);
      expect(result.stdout).toContain('skills sync');
      expect(result.stdout).not.toContain('experimental_');
    });
  });
});

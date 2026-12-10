import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Sandbox, entries, isSymlink, readSkill } from './sandbox.ts';

const NPM_FLAGS = ['--no-audit', '--no-fund', '--ignore-scripts'];

async function npmProject(name: string, pkg: Record<string, unknown> = {}): Promise<Sandbox> {
  const sandbox = await Sandbox.create(name);
  await sandbox.writeProjectFile(
    'package.json',
    JSON.stringify({ name: `e2e-${name}`, private: true, ...pkg }, null, 2)
  );
  return sandbox;
}

describe('npm packages (sync)', () => {
  it('links skills shipped by a registry package and cleans up after uninstall', async () => {
    const sandbox = await npmProject('npm-registry');
    // agent-browser ships skills/agent-browser/SKILL.md; its postinstall downloads
    // a native binary the CLI never needs, hence --ignore-scripts.
    await sandbox.run('npm', ['install', '-D', ...NPM_FLAGS, 'agent-browser']);
    const { version } = JSON.parse(
      readFileSync(sandbox.path('node_modules', 'agent-browser', 'package.json'), 'utf8')
    ) as { version: string };

    await sandbox.skills(['sync', '-a', 'claude-code', '-y']);

    const canonical = sandbox.path('.agents', 'skills', 'agent-browser');
    const link = sandbox.path('.claude', 'skills', 'agent-browser');
    expect(readSkill(link).name).toBe('agent-browser');
    // Linked into node_modules so it updates with the dependency.
    expect(isSymlink(canonical)).toBe(true);
    expect(realpathSync(canonical)).toBe(
      realpathSync(sandbox.path('node_modules', 'agent-browser', 'skills', 'agent-browser'))
    );
    expect(realpathSync(link)).toBe(realpathSync(canonical));
    expect(sandbox.projectLock().skills['agent-browser']).toMatchObject({
      source: 'agent-browser',
      sourceType: 'node_modules',
      version,
    });

    // Re-running with an unchanged tree is a no-op, so it passes frozen.
    await sandbox.skills(['sync', '-a', 'claude-code', '-y', '--frozen-lockfile']);

    await sandbox.run('npm', ['uninstall', ...NPM_FLAGS, 'agent-browser']);
    await sandbox.skills(['sync', '-a', 'claude-code', '-y']);
    expect(existsSync(canonical)).toBe(false);
    expect(existsSync(link)).toBe(false);
    expect(sandbox.projectLock().skills['agent-browser']).toBeUndefined();
  });

  it('syncs a tarball package with dist/skills and a remote skills pack', async () => {
    // A local package, packed and installed from its tarball like a real publish.
    const sandbox = await npmProject('npm-tarball');
    const pkgDir = join(sandbox.root, 'fixture-pkg');
    await mkdir(join(pkgDir, 'dist', 'skills', 'lib-helper'), { recursive: true });
    await writeFile(
      join(pkgDir, 'package.json'),
      JSON.stringify({
        name: '@e2e/skill-lib',
        version: '1.2.3',
        files: ['dist'],
        // Shareable pack: consumers also get this remote skill.
        skills: ['mattpocock/skills@tdd'],
      })
    );
    await writeFile(
      join(pkgDir, 'dist', 'skills', 'lib-helper', 'SKILL.md'),
      '---\nname: lib-helper\ndescription: Helper skill shipped in dist/skills\n---\n\n# lib-helper\n'
    );
    await sandbox.run('npm', ['pack', '--pack-destination', sandbox.root], { cwd: pkgDir });
    const [tgz] = (await readdir(sandbox.root)).filter((f) => f.endsWith('.tgz'));
    await sandbox.run('npm', ['install', '-D', ...NPM_FLAGS, join(sandbox.root, tgz!)]);

    const sync = (...args: string[]) =>
      sandbox.skills(['sync', '--copy', '-a', 'claude-code', '-y', ...args]);

    // --dry-run plans both skills but writes nothing.
    const dry = await sync('--dry-run');
    expect(dry.output).toContain('lib-helper');
    // Remote entries are planned by source, attributed to the declaring package.
    expect(dry.output).toMatch(/mattpocock\/skills ← @e2e\/skill-lib \(remote\)/);
    expect(entries(sandbox.path('.agents'))).toEqual([]);
    expect(existsSync(sandbox.path('skills-lock.json'))).toBe(false);

    // Remote entries are filtered by the package that declares them.
    await sync('--exclude', '@e2e/skill-lib#tdd');
    expect(entries(sandbox.path('.claude', 'skills'))).toEqual(['lib-helper']);

    await sync();
    const helper = sandbox.path('.claude', 'skills', 'lib-helper');
    expect(readSkill(helper).name).toBe('lib-helper');
    expect(readSkill(sandbox.path('.claude', 'skills', 'tdd')).name).toBe('tdd');
    // --copy: the shared copy is a real directory, not a link into node_modules.
    expect(isSymlink(sandbox.path('.agents', 'skills', 'lib-helper'))).toBe(false);

    const lock = sandbox.projectLock().skills;
    expect(lock['lib-helper']).toMatchObject({
      source: '@e2e/skill-lib',
      sourceType: 'node_modules',
      version: '1.2.3',
    });
    expect(lock['tdd']).toMatchObject({ source: 'mattpocock/skills', sourceType: 'github' });
  });

  it('does nothing in a project without skill-shipping dependencies', async () => {
    const sandbox = await npmProject('npm-empty');
    await sandbox.skills(['sync', '-a', 'claude-code', '-y']);
    expect(entries(sandbox.path('.agents', 'skills'))).toEqual([]);
    expect(entries(sandbox.path('.claude', 'skills'))).toEqual([]);
  });

  it('preserves npm skills when the project manifest becomes invalid', async () => {
    const sandbox = await npmProject('npm-invalid-manifest');
    const fixture = join(sandbox.root, 'fixture-pkg');
    const skillDir = join(fixture, 'skills', 'root-helper');
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(fixture, 'package.json'),
      JSON.stringify({ name: 'root-skill-fixture', version: '1.0.0' })
    );
    const skill = '---\nname: root-helper\ndescription: A local npm skill\n---\n\n# root-helper\n';
    await writeFile(join(skillDir, 'SKILL.md'), skill);
    await sandbox.run('npm', ['install', ...NPM_FLAGS, '--install-links', fixture]);
    await sandbox.writeProjectFile('.gitignore', 'node_modules/\n');
    const args = [
      'sync',
      '-y',
      '-a',
      'claude-code',
      '--copy',
      '--no-remote',
      '--no-frozen-lockfile',
    ];
    await sandbox.skills(args);

    const installed = sandbox.path('.claude', 'skills', 'root-helper', 'SKILL.md');
    const lock = sandbox.path('skills-lock.json');
    const gitignore = sandbox.path('.gitignore');
    expect(readFileSync(installed, 'utf8')).toBe(skill);
    expect(sandbox.projectLock().skills['root-helper']).toMatchObject({
      source: 'root-skill-fixture',
      sourceType: 'node_modules',
    });
    expect(readFileSync(gitignore, 'utf8')).toContain('/.claude/skills/root-helper');
    const source = sandbox.path(
      'node_modules',
      'root-skill-fixture',
      'skills',
      'root-helper',
      'SKILL.md'
    );
    const files = [installed, lock, gitignore, source];
    const before = files.map((file) => readFileSync(file, 'utf8'));

    await sandbox.writeProjectFile('package.json', '{"dependencies":');
    const result = await sandbox.skills(args, { check: false });

    expect.soft(result.code).toBe(1);
    expect.soft(result.output).toContain('SKILLS_INVALID_ROOT_PACKAGE_JSON');
    expect.soft(result.output).toContain(join(realpathSync(sandbox.project), 'package.json'));
    expect.soft(result.output).toContain('Unexpected end of JSON input');
    expect(files.map((file) => (existsSync(file) ? readFileSync(file, 'utf8') : null))).toEqual(
      before
    );
  });
});

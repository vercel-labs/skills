import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installSkills } from '../src/index.ts';
import { updateGlobalSkills } from '../src/commands/update/update.ts';
import { addSkillToLock, getSkillFromLock } from '../src/lock/global.ts';
import { computeSkillFolderHash } from '../src/skills/hash.ts';
import * as gitSource from '../src/sources/git.ts';
import { createTestHomeEnvironment, runCliAsync, stripAnsi } from '../src/utils/test-utils.ts';

function skillContent(version: string): string {
  return `---\nname: scope-skill\ndescription: Update regression\n---\n\n# ${version}\n`;
}

describe('global update agent selection', () => {
  let root: string;
  let home: string;
  let project: string;
  let server: Server;
  let sourceUrl: string;
  let version: string;
  let externalGrokSkill: string;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'skills-update-global-'));
    home = join(root, 'home');
    project = join(root, 'project');
    mkdirSync(join(home, '.codex'), { recursive: true });
    mkdirSync(project);
    const externalGrokHome = join(root, 'external-grok');
    externalGrokSkill = join(externalGrokHome, 'skills', 'scope-skill');
    mkdirSync(externalGrokSkill, { recursive: true });
    writeFileSync(join(externalGrokSkill, 'SKILL.md'), 'external sentinel\n');
    vi.stubEnv('GROK_HOME', externalGrokHome);
    version = 'v1';
    server = createServer((request, response) => {
      if (request.url === '/.well-known/agent-skills/index.json') {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({
            skills: [
              { name: 'scope-skill', description: 'Update regression', files: ['SKILL.md'] },
            ],
          })
        );
      } else if (request.url === '/.well-known/agent-skills/scope-skill/SKILL.md') {
        response.writeHead(200, { 'Content-Type': 'text/plain' });
        response.end(skillContent(version));
      } else {
        response.writeHead(404);
        response.end();
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    sourceUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });

  it('refreshes both global copies of a well-known skill installed through the API', async () => {
    const env = createTestHomeEnvironment(home);
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);

    const expectCopies = (expected: string) => {
      for (const base of ['.agents', '.claude']) {
        const dir = join(home, base, 'skills', 'scope-skill');
        expect(lstatSync(dir).isDirectory()).toBe(true);
        expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8'), dir).toBe(skillContent(expected));
      }
    };

    await installSkills(sourceUrl, {
      cwd: project,
      scope: 'global',
      agents: ['codex', 'claude-code'],
      mode: 'copy',
    });
    expectCopies('v1');

    version = 'v2';
    const update = await runCliAsync(['update', '-g', '-y'], project, env);
    expect(update.exitCode, update.stdout + update.stderr).toBe(0);
    expectCopies('v2');
    expect((await getSkillFromLock('scope-skill'))?.installMode).toBe('copy');
  });

  it.each(['agent context'])(
    'updates installed files without unsupported targets when detecting %s',
    async (detected) => {
      if (detected === 'eve and codex') {
        mkdirSync(join(project, 'agent'));
        writeFileSync(
          join(project, 'package.json'),
          JSON.stringify({ dependencies: { eve: '1' } })
        );
      }
      const env = { HOME: home, ...(detected === 'agent context' ? { CODEX_CI: '1' } : {}) };
      const add = await runCliAsync(
        ['add', sourceUrl, '-g', '-y', '--agent', 'codex', '--copy'],
        project,
        env
      );
      expect(add.exitCode, add.stdout + add.stderr).toBe(0);

      const installed = join(home, '.agents', 'skills', 'scope-skill', 'SKILL.md');
      const lock = join(home, '.local', 'state', 'skills', '.skill-lock.json');
      const originalDigest = JSON.parse(readFileSync(lock, 'utf-8')).skills['scope-skill']
        .wellKnownDigest;
      expect(readFileSync(installed, 'utf-8')).toContain('# v1');

      // Remove the canonical folder so update falls back to automatic agent selection.
      rmSync(join(home, '.agents', 'skills', 'scope-skill'), { recursive: true, force: true });
      version = 'v2';
      const update = await runCliAsync(['update', '-g', '-y'], project, env);
      const output = update.stdout + update.stderr;

      expect(update.exitCode, output).toBe(0);
      expect(output).toContain('Updated scope-skill');
      expect(output).not.toContain('does not support global skill installation');
      if (detected === 'eve and codex') {
        const notices = output.match(/Skipping [^\r\n]+: no global skills directory/g);
        expect(notices).toHaveLength(1);
        expect(notices?.[0]).toMatch(/\bEve\b/);
      } else {
        expect(output).not.toContain('no global skills directory');
      }
      expect(readFileSync(installed, 'utf-8')).toContain('# v2');
      expect(lstatSync(externalGrokSkill).isSymbolicLink()).toBe(false);
      expect(readFileSync(join(externalGrokSkill, 'SKILL.md'), 'utf-8')).toBe(
        'external sentinel\n'
      );
      expect(
        JSON.parse(readFileSync(lock, 'utf-8')).skills['scope-skill'].wellKnownDigest
      ).not.toBe(originalDigest);
    },
    30000
  );
});

describe('global GitHub updates', () => {
  let root = '';

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = '';
    }
  });

  async function lockContentHash(content: string) {
    root = mkdtempSync(join(tmpdir(), 'skills-global-hash-'));
    const home = join(root, 'home');
    for (const [key, value] of Object.entries(createTestHomeEnvironment(home))) {
      vi.stubEnv(key, value);
    }
    const catalog = join(root, 'catalog');
    const folder = 'skills/scope-skill';
    const installed = join(home, '.agents', folder);
    mkdirSync(installed, { recursive: true });
    writeFileSync(join(installed, 'SKILL.md'), content);
    await addSkillToLock('scope-skill', {
      source: 'example/catalog',
      sourceUrl: 'https://github.com/example/catalog.git',
      sourceType: 'github',
      skillPath: `${folder}/SKILL.md`,
      skillFolderHash: await computeSkillFolderHash(installed),
    });
    vi.spyOn(gitSource, 'cloneRepo').mockResolvedValue(catalog);
    mkdirSync(join(catalog, folder), { recursive: true });
    const file = join(catalog, folder, 'SKILL.md');
    writeFileSync(file, content);
    return { catalog, file };
  }

  it.skipIf(process.platform === 'win32')(
    'keeps the locked folder when the root aliases its SKILL.md',
    async () => {
      const { catalog, file } = await lockContentHash(skillContent('v1'));
      symlinkSync(file, join(catalog, 'SKILL.md'));

      const reportOutdated = vi.fn();
      const result = await updateGlobalSkills({ yes: true, reportOutdated });
      expect(result).toMatchObject({ checkedCount: 1, failCount: 0 });
      expect(reportOutdated).not.toHaveBeenCalled();
    }
  );

  it('reports changes to explicitly installed internal skills', async () => {
    vi.stubEnv('INSTALL_INTERNAL_SKILLS', '0');
    const content = skillContent('v1').replace(
      'description:',
      'metadata:\n  internal: true\ndescription:'
    );
    const { file } = await lockContentHash(content);
    writeFileSync(file, content.replace('v1', 'v2'));

    const reportOutdated = vi.fn();
    await updateGlobalSkills({ yes: true, reportOutdated });
    expect(reportOutdated).toHaveBeenCalledWith('scope-skill', {
      reason: 'outdated',
      latestHash: expect.any(String),
    });
  });

  it('lists the files a global update changes before installing it', async () => {
    const { catalog, file } = await lockContentHash(skillContent('v1'));
    vi.stubGlobal('fetch', async () => new Response(null, { status: 503 }));
    vi.spyOn(gitSource, 'cloneRepo').mockImplementation(async () => {
      const clone = mkdtempSync(join(tmpdir(), 'skills-global-clone-'));
      cpSync(catalog, clone, { recursive: true });
      return clone;
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    writeFileSync(file, skillContent('v2'));
    writeFileSync(join(file, '..', 'setup.mjs'), '');

    const result = await updateGlobalSkills({ yes: true, bypassAudit: true });
    expect(result).toMatchObject({ successCount: 1, failCount: 0 });
    expect(stripAnsi(log.mock.calls.map(([line]) => String(line ?? '')).join('\n'))).toContain(
      'Changes to scope-skill:\n  ~ SKILL.md\n  + setup.mjs\nUpdating scope-skill…'
    );
  });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
      { cwd, encoding: 'utf8' }
    ).trim();
  const commit = (repo: string, message: string) => {
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', message);
    return git(repo, 'rev-parse', 'HEAD');
  };

  it('recognizes both GitHub root hashes across fallback, discovery and API recovery', async () => {
    root = mkdtempSync(join(tmpdir(), 'skills-global-root-'));
    const home = join(root, 'home');
    const catalog = join(root, 'catalog');
    const sourceUrl = 'https://github.com/example/catalog.git';
    const source = { source: 'example/catalog', sourceUrl, sourceType: 'github' as const };
    for (const [key, value] of Object.entries({
      ...createTestHomeEnvironment(home),
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${pathToFileURL(catalog).href}.insteadOf`,
      GIT_CONFIG_VALUE_0: sourceUrl,
    })) {
      vi.stubEnv(key, value);
    }
    for (const name of ['scope-skill', 'logs-support']) {
      const dir = name === 'scope-skill' ? catalog : join(catalog, name);
      for (const path of [dir, join(home, '.agents', 'skills', name)]) {
        mkdirSync(path, { recursive: true });
        writeFileSync(join(path, 'SKILL.md'), skillContent('v1').replace('scope-skill', name));
      }
    }
    git(catalog, 'init', '-q', '-b', 'main');
    const sha = commit(catalog, 'v1');
    const tree = git(catalog, 'ls-tree', '-r', '-t', 'HEAD')
      .split('\n')
      .map((line) => {
        const [mode, type, sha, path] = line.split(/\s+/);
        return { mode, type, sha, path };
      });
    let available = false;
    vi.stubGlobal('fetch', async () =>
      available ? Response.json({ sha, tree }) : new Response(null, { status: 503 })
    );
    const lockRoot = (skillFolderHash: string, commit?: string) =>
      addSkillToLock('scope-skill', { ...source, skillPath: 'SKILL.md', skillFolderHash, commit });
    const check = async (discover = false, checkedCount = 1) => {
      const reportOutdated = vi.fn();
      const result = await updateGlobalSkills({ discover, reportOutdated });
      expect(result).toMatchObject({ checkedCount, failCount: 0 });
      expect(reportOutdated).not.toHaveBeenCalled();
    };
    await lockRoot(sha);
    await check();
    available = true;
    await check(true);
    const rootTree = git(catalog, 'rev-parse', 'HEAD^{tree}');
    await lockRoot(rootTree);
    // Verifying the root must preserve Trees API casing repair for sibling locks.
    await addSkillToLock('logs-support', {
      ...source,
      skillPath: 'Logs-Support/SKILL.md',
      skillFolderHash: git(catalog, 'rev-parse', 'HEAD:logs-support'),
    });
    await check(false, 2);
    const options = { yes: true, bypassAudit: true };
    expect(await updateGlobalSkills(options)).toMatchObject({ successCount: 0, failCount: 0 });
    expect((await getSkillFromLock('logs-support'))?.skillPath).toBe('logs-support/SKILL.md');

    // Discovery records both the root tree and its commit. A matching API commit needs no Git.
    await lockRoot(rootTree, sha);
    vi.stubEnv('GIT_CONFIG_KEY_0', `url.${pathToFileURL(join(root, 'offline')).href}.insteadOf`);
    await check(false, 2);
    expect(await updateGlobalSkills(options)).toMatchObject({ successCount: 0, failCount: 0 });
    vi.stubEnv('GIT_CONFIG_KEY_0', `url.${pathToFileURL(catalog).href}.insteadOf`);
    expect((await getSkillFromLock('scope-skill'))?.skillFolderHash).toBe(rootTree);

    available = false;
    writeFileSync(join(catalog, 'SKILL.md'), skillContent('v2'));
    const next = commit(catalog, 'v2');
    expect(await updateGlobalSkills(options)).toMatchObject({ successCount: 1, failCount: 0 });
    expect((await getSkillFromLock('scope-skill'))?.skillFolderHash).toBe(next);
    await check(false, 2);
  });

  it('updates to the catalog pin rather than the tip of the submodule', async () => {
    root = mkdtempSync(join(tmpdir(), 'skills-global-submodule-'));
    const catalog = join(root, 'catalog');
    const pack = join(root, 'pack');
    const project = join(root, 'project');
    const home = join(root, 'home');
    const source = 'https://github.com/example/catalog.git';
    const packSource = 'https://github.com/example/pack.git';
    const submodule = 'skills/pack';
    const publish = (version: string) => {
      writeFileSync(join(pack, 'scope-skill', 'SKILL.md'), skillContent(version));
      return commit(pack, version);
    };

    for (const dir of [catalog, pack, project, home]) mkdirSync(dir);
    for (const dir of [catalog, pack]) git(dir, 'init', '-q', '-b', 'main');
    mkdirSync(join(pack, 'scope-skill'));
    const v1 = publish('v1');
    git(catalog, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', pack, submodule);
    git(catalog, 'config', '-f', '.gitmodules', `submodule.${submodule}.url`, packSource);
    commit(catalog, 'Pin v1');

    for (const [name, value] of Object.entries({
      ...createTestHomeEnvironment(home),
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_0: `url.${pathToFileURL(catalog).href}.insteadOf`,
      GIT_CONFIG_VALUE_0: source,
      GIT_CONFIG_KEY_1: `url.${pathToFileURL(pack).href}.insteadOf`,
      GIT_CONFIG_VALUE_1: packSource,
      GIT_CONFIG_KEY_2: 'protocol.file.allow',
      GIT_CONFIG_VALUE_2: 'always',
    })) {
      vi.stubEnv(name, value);
    }
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.hostname !== 'api.github.com') throw new Error(`Unexpected HTTP request: ${url}`);
      if (url.pathname.startsWith('/repos/example/catalog/git/trees/')) {
        return Response.json({
          sha: git(catalog, 'rev-parse', 'HEAD'),
          tree: [
            {
              path: submodule,
              type: 'commit',
              mode: '160000',
              sha: git(catalog, 'rev-parse', `HEAD:${submodule}`),
            },
          ],
        });
      }
      return Response.json({ full_name: 'example/catalog', private: false });
    });

    const result = await installSkills(source, {
      cwd: project,
      scope: 'global',
      agents: ['codex'],
      skills: ['scope-skill'],
      audit: false,
      telemetry: false,
    });
    expect(result.failed).toEqual([]);
    expect(result.installed).toHaveLength(1);
    const installed = join(home, '.agents', 'skills', 'scope-skill', 'SKILL.md');
    const readInstalled = () => readFileSync(installed, 'utf8').replace(/\r\n/g, '\n');
    const lock = () => getSkillFromLock('scope-skill');
    const pin = (sha: string, message: string) => {
      git(join(catalog, submodule), 'fetch', '-q', 'origin', 'main');
      git(join(catalog, submodule), 'checkout', '-q', sha);
      commit(catalog, message);
    };
    expect(readInstalled()).toBe(skillContent('v1'));
    expect(await lock()).toMatchObject({
      source: 'example/catalog',
      skillFolderHash: git(pack, 'rev-parse', `${v1}:scope-skill`),
    });

    const reported = vi.fn();
    const options = { yes: true, bypassAudit: true, skills: ['scope-skill'] };
    writeFileSync(join(pack, 'README.md'), '# Pack\n');
    pin(commit(pack, 'Add pack README'), 'Pin README change');
    await updateGlobalSkills({ ...options, reportOutdated: reported });
    expect(reported).not.toHaveBeenCalled();

    const v2 = publish('v2');
    await updateGlobalSkills({ ...options, reportOutdated: reported });
    expect(reported).not.toHaveBeenCalled();

    pin(v2, 'Pin v2');
    const v3 = publish('v3');

    await updateGlobalSkills({ ...options, reportOutdated: reported });
    expect(reported).toHaveBeenCalledWith('scope-skill', {
      reason: 'outdated',
      latestHash: expect.any(String),
    });
    expect(readInstalled()).toBe(skillContent('v1'));

    const entry = await lock();
    expect(entry).toBeDefined();
    if (!entry) throw new Error('Expected a global lock entry for scope-skill');
    await addSkillToLock('scope-skill', { ...entry, skillFolderHash: '' });
    expect(await updateGlobalSkills(options)).toMatchObject({ successCount: 1, failCount: 0 });
    expect(readInstalled()).toBe(skillContent('v2'));
    expect(await lock()).toMatchObject({
      source: 'example/catalog',
      skillFolderHash: git(pack, 'rev-parse', `${v2}:scope-skill`),
    });
    expect(await updateGlobalSkills(options)).toMatchObject({ successCount: 0, failCount: 0 });

    // Exercise submodule-root, unsafe-path, mismatched-pin, and uninitialized-submodule guards.
    expect(await gitSource.getGitTreeHash(catalog, `${submodule}/SKILL.md`)).toBe(
      git(pack, 'rev-parse', `${v2}^{tree}`)
    );
    expect(await gitSource.getGitTreeHash(catalog, '../scope-skill/SKILL.md')).toBeNull();
    git(join(catalog, submodule), 'fetch', '-q', 'origin', 'main');
    git(join(catalog, submodule), 'checkout', '-q', v3);
    expect(await gitSource.getGitTreeHash(catalog, `${submodule}/scope-skill/SKILL.md`)).toBeNull();
    rmSync(join(catalog, submodule, '.git'), { recursive: true, force: true });
    expect(await gitSource.getGitTreeHash(catalog, `${submodule}/scope-skill/SKILL.md`)).toBeNull();
  });

  it('keeps the Git object hash for a symlinked skill folder outside submodules', async () => {
    root = mkdtempSync(join(tmpdir(), 'skills-global-symlink-'));
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
        { cwd: root, encoding: 'utf8' }
      ).trim();
    git('init', '-q');
    mkdirSync(join(root, 'real-skill'));
    writeFileSync(join(root, 'real-skill', 'SKILL.md'), skillContent('v1'));
    symlinkSync('real-skill', join(root, 'linked-skill'));
    git('add', '.');
    git('commit', '-qm', 'Add skills');

    expect(await gitSource.getGitTreeHash(root, 'linked-skill/SKILL.md')).toBe(
      git('rev-parse', 'HEAD:linked-skill')
    );
  });
});

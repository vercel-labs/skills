import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ambientAgentEnvKeys, runCli } from '../src/utils/test-utils.ts';

type Api = typeof import('../src/index.ts');
type DiagnosticCode = import('../src/index.ts').DiagnosticCode;

// USERPROFILE is what os.homedir() reads on Windows.
const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'XDG_CONFIG_HOME',
  'XDG_STATE_HOME',
  'DISABLE_TELEMETRY',
] as const;
// Agent home overrides; any of them would point global installs outside the temp HOME.
const AGENT_HOME_KEYS = [
  'APPDATA',
  'AUTOHAND_HOME',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'FLATPAK_XDG_CONFIG_HOME',
  'GROK_HOME',
  'HERMES_DATA_DIR_SUFFIX',
  'HERMES_HOME',
  'LOCALAPPDATA',
  'OPENCLAW_HOME',
  'OPENCLAW_STATE_DIR',
  'QWEN_HOME',
  'REASONIX_HOME',
  'SARVAM_HOME',
  'VIBE_HOME',
];

let root: string;
let cwd: string;
let source: string;
let savedEnv: Record<string, string | undefined>;
let ambientEnv: Record<string, string | undefined>;
let api: Api;

function writeSkill(dir: string, name: string): void {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(
    join(dir, name, 'SKILL.md'),
    `---\nname: ${name}\ndescription: The ${name} skill\n---\n\n# ${name}\n`
  );
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'skills-api-'));
  cwd = join(root, 'project');
  source = join(root, 'source');
  mkdirSync(join(cwd, '.claude'), { recursive: true });
  mkdirSync(join(cwd, '.cursor'), { recursive: true });
  writeSkill(join(source, 'skills'), 'alpha');
  writeSkill(join(source, 'skills'), 'beta');

  savedEnv = Object.fromEntries(
    [...ENV_KEYS, ...AGENT_HOME_KEYS].map((key) => [key, process.env[key]])
  );
  for (const key of AGENT_HOME_KEYS) delete process.env[key];
  // Hide the surrounding agent session or CI run from agent detection.
  ambientEnv = Object.fromEntries(ambientAgentEnvKeys().map((key) => [key, process.env[key]]));
  for (const key of Object.keys(ambientEnv)) delete process.env[key];
  process.env.HOME = join(root, 'home');
  process.env.USERPROFILE = process.env.HOME;
  process.env.XDG_CONFIG_HOME = join(root, 'home', '.config');
  process.env.XDG_STATE_HOME = join(root, 'home', '.local', 'state');
  process.env.DISABLE_TELEMETRY = '1';
  mkdirSync(process.env.HOME, { recursive: true });

  // Agent paths are computed from HOME when the module loads.
  vi.resetModules();
  api = await import('../src/index.ts');
});

afterEach(() => {
  for (const key of [...ENV_KEYS, ...AGENT_HOME_KEYS]) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  for (const [key, value] of Object.entries(ambientEnv)) process.env[key] = value;
  vi.doUnmock('../src/commands/add/pipeline.ts');
  vi.doUnmock('../src/agents/detect.ts');
  vi.doUnmock('../src/sources/git.ts');
  rmSync(root, { recursive: true, force: true });
});

async function expectCode(promise: Promise<unknown>, code: DiagnosticCode): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e
  );
  expect(error).toMatchObject({ code });
  expect(api.diagnostics[code].is(error)).toBe(true);
}

describe('diagnostics', () => {
  it('explains that a Git repository may be missing or private (#3036)', () => {
    const error = api.diagnostics.SKILLS_GIT_AUTH_FAILED({
      url: 'https://github.com/owner/repo.git',
      sshUrl: 'git@github.com:owner/repo.git',
      host: 'github.com',
    });
    expect(error.message).toContain('Check the repository URL');
    expect(error.message).toContain('private');
  });

  it('keeps the deprecated isDiagnostic working', () => {
    const error = api.diagnostics.SKILLS_GIT_AUTH_FAILED({ url: 'u', host: 'h' });
    expect(api.isDiagnostic(error, 'SKILLS_GIT_CLONE_TIMEOUT', 'SKILLS_GIT_AUTH_FAILED')).toBe(
      true
    );
    expect(api.isDiagnostic(error, 'SKILLS_GIT_CLONE_FAILED')).toBe(false);
  });
});

describe('detectAgents', () => {
  it('freezes the result and the list of allowed agents', async () => {
    mkdirSync(join(root, 'home', '.cursor'));
    const result = await api.detectAgents({ cwd, config: { agents: { include: ['cursor'] } } });

    expect(result.agents.map((agent) => agent.id)).toEqual(['cursor']);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.agents)).toBe(true);
  });
});

describe('installSkills', () => {
  it('honors cancellation in install:start before writing to the project', async () => {
    const reason = new Error('Install cancelled');
    const runCancelled = async (abortOn: string, extra?: { exclude?: string[] }) => {
      const controller = new AbortController();
      const progress: string[] = [];
      await expect(
        api.installSkills(source, {
          cwd,
          skills: ['alpha'],
          agents: ['universal'],
          signal: controller.signal,
          ...extra,
          onProgress({ type }) {
            progress.push(type);
            if (type === abortOn) controller.abort(reason);
          },
        })
      ).rejects.toBe(reason);
      return progress;
    };

    expect(await runCancelled('install:start')).not.toContain('install:done');
    expect(existsSync(join(cwd, '.agents'))).toBe(false);
    expect(existsSync(join(cwd, 'skills-lock.json'))).toBe(false);

    expect(await runCancelled('install:start', { exclude: ['alpha'] })).not.toContain(
      'install:done'
    );
    expect(await runCancelled('resolve:done', { exclude: ['alpha'] })).not.toContain(
      'install:start'
    );
  });

  it('copies into a missing agent directory when it is the only target (#2058)', async () => {
    mkdirSync(join(process.env.HOME!, '.trae'), { recursive: true });
    const result = await api.installSkills(source, {
      cwd,
      skills: ['alpha'],
      config: { agents: { include: ['trae'] } },
    });

    expect(result.skipped).toEqual([]);
    expect(result.installed.map((t) => [t.agent, t.mode])).toEqual([['trae', 'copy']]);
    expect(existsSync(join(cwd, '.trae/skills/alpha/SKILL.md'))).toBe(true);
  });

  it('reports agents config does not allow and installs into the rest', async () => {
    const result = await api.installSkills(source, {
      cwd,
      skills: ['alpha'],
      agents: ['claude-code', 'cursor'],
      config: { agents: { exclude: ['cursor'] } },
    });
    expect(result.installed.map((t) => t.agent)).toEqual(['claude-code']);
    expect(result.failed).toEqual([
      expect.objectContaining({
        skill: 'alpha',
        agent: 'cursor',
        code: 'SKILLS_AGENT_NOT_ALLOWED',
      }),
    ]);
  });

  it('rejects unknown skills and agents before writing anything', async () => {
    await expectCode(
      api.installSkills(source, { cwd, skills: ['gamma'] }),
      'SKILLS_NO_MATCHING_SKILLS'
    );
    await expectCode(api.installSkills(source, { cwd, agents: ['nope'] }), 'SKILLS_INVALID_AGENTS');
    await expectCode(
      api.installSkills(source, { cwd, scope: 'nope' as never }),
      'SKILLS_INVALID_OPTION_VALUE'
    );
    expect(existsSync(join(cwd, '.agents'))).toBe(false);
  });

  it('reports an invalid project lock instead of overwriting it', async () => {
    writeFileSync(join(cwd, 'skills-lock.json'), '{ not json');
    await expectCode(
      api.installSkills(source, { cwd, agents: ['cursor'] }),
      'SKILLS_INVALID_LOCAL_LOCK'
    );
  });

  it('does not pick Eve alone for a global install in an Eve project', async () => {
    vi.doMock('../src/agents/detect.ts', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../src/agents/detect.ts')>()),
      detectAgent: async () => ({ isAgent: false }),
    }));
    vi.resetModules();
    const mocked: Api = await import('../src/index.ts');
    mkdirSync(join(cwd, 'agent'));
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ dependencies: { eve: '1' } }));

    const result = await mocked.installSkills(source, {
      cwd,
      skills: ['alpha'],
      scope: 'global',
    });

    const targets = result.installed.map((skill) => skill.agent);
    expect(targets.length).toBeGreaterThan(0);
    expect(targets).not.toContain('eve');
    expect(existsSync(join(process.env.HOME!, '.agents/skills/alpha/SKILL.md'))).toBe(true);
  });
});

describe('telemetry', () => {
  it('is sent unless turned off per call or in config', async () => {
    const trackSourceInstall = vi.fn(async () => {});
    vi.doMock('../src/commands/add/pipeline.ts', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../src/commands/add/pipeline.ts')>()),
      trackSourceInstall,
    }));
    vi.resetModules();
    const mocked: Api = await import('../src/index.ts');

    await mocked.installSkills(source, { cwd, skills: ['alpha'], agents: ['cursor'] });
    expect(trackSourceInstall).toHaveBeenCalledTimes(1);

    await mocked.installSkills(source, { cwd, agents: ['cursor'], telemetry: false });
    await mocked.installSkills(source, { cwd, agents: ['cursor'], config: { telemetry: false } });
    expect(trackSourceInstall).toHaveBeenCalledTimes(1);
  });
});

describe('rename', () => {
  const lockOf = () => JSON.parse(readFileSync(join(cwd, 'skills-lock.json'), 'utf-8'));
  const skillMd = (name: string) =>
    readFileSync(join(cwd, `.claude/skills/${name}/SKILL.md`), 'utf-8');

  it('installs a skill under a new name and lists where it came from', async () => {
    const result = await api.installSkills(source, {
      cwd,
      skills: ['alpha'],
      rename: { alpha: 'gamma' },
      agents: ['claude-code'],
    });

    expect(result.installed.map((target) => target.skill)).toEqual(['gamma']);
    expect(skillMd('gamma')).toContain('name: gamma\n');
    expect(lockOf().skills.gamma.skillName).toBe('alpha');
    const listed = await api.listSkills({ cwd, scope: 'project' });
    expect(listed.skills).toEqual([
      expect.objectContaining({ name: 'gamma', source, renamedFrom: 'alpha' }),
    ]);
  });

  it('rejects a bad map before writing anything', async () => {
    const install = (rename: unknown, skills?: string[]) =>
      api.installSkills(source, {
        cwd,
        agents: ['claude-code'],
        ...(skills && { skills }),
        rename: rename as Record<string, string>,
      });

    await expect(install('gamma')).rejects.toMatchObject({ code: 'SKILLS_INVALID_OPTION_VALUE' });
    await expect(install({ alpha: '../gamma' })).rejects.toMatchObject({
      code: 'SKILLS_INVALID_OPTION_VALUE',
    });
    // A key must name a skill being installed
    await expect(install({ nope: 'gamma' })).rejects.toMatchObject({
      code: 'SKILLS_NO_MATCHING_SKILLS',
    });
    await expect(install({ beta: 'gamma' }, ['alpha'])).rejects.toMatchObject({
      code: 'SKILLS_NO_MATCHING_SKILLS',
    });
    // No two skills may end up with one name
    await expect(install({ alpha: 'beta' })).rejects.toMatchObject({
      code: 'SKILLS_INVALID_OPTION_VALUE',
    });
    await expect(install({ alpha: 'gamma', beta: 'gamma' })).rejects.toMatchObject({
      code: 'SKILLS_INVALID_OPTION_VALUE',
    });
    expect(existsSync(join(cwd, 'skills-lock.json'))).toBe(false);
    expect(existsSync(join(cwd, '.claude/skills'))).toBe(false);
  });
});

describe('listSkills and removeSkills', () => {
  it('lists an explicitly installed internal skill in the CLI and API', async () => {
    writeFileSync(
      join(source, 'skills', 'alpha', 'SKILL.md'),
      '---\nname: alpha\ndescription: Internal skill\nmetadata:\n  internal: true\n---\n'
    );
    const { installed } = await api.installSkills(source, {
      cwd,
      skills: ['alpha'],
      includeInternal: true,
      agents: ['claude-code'],
      mode: 'copy',
    });
    expect(installed).toHaveLength(1);

    const cli = runCli(['list', '--json'], cwd);
    expect(cli.exitCode).toBe(0);
    expect(JSON.parse(cli.stdout)).toMatchObject([{ name: 'alpha', status: 'tracked' }]);

    const { skills } = await api.listSkills({ cwd, scope: 'project' });
    expect(skills).toMatchObject([
      {
        name: 'alpha',
        path: installed[0]!.path,
        status: 'tracked',
        metadata: { internal: true },
        targets: installed,
      },
    ]);
  });

  it.each([
    ['universal', undefined],
    ['eve', undefined],
    ['universal', ['claude-code']],
    ['eve', ['claude-code']],
  ] as const)(
    'keeps the project %s skill when removing globally with targets %j',
    async (projectAgent, removeAgents) => {
      const project = await api.installSkills(source, {
        cwd,
        skills: ['alpha'],
        agents: [projectAgent],
        mode: 'copy',
      });
      const projectPath = project.installed[0]!.path;
      const projectContent = readFileSync(join(projectPath, 'SKILL.md'), 'utf-8');
      const projectLock = readFileSync(join(cwd, 'skills-lock.json'), 'utf-8');
      const evePaths = [
        join(cwd, 'agent/subagents/helper/skills'),
        join(root, 'home/agent/skills'),
      ];
      for (const path of evePaths) writeSkill(path, 'alpha');
      const eveContents = evePaths.map((path) =>
        readFileSync(join(path, 'alpha/SKILL.md'), 'utf-8')
      );
      const global = await api.installSkills(source, {
        cwd,
        scope: 'global',
        skills: ['alpha'],
        agents: ['universal', 'claude-code'],
        mode: 'copy',
      });

      const removed = await api.removeSkills(['alpha'], {
        cwd,
        scope: 'global',
        agents: removeAgents,
      });

      expect(removed).toEqual({ removed: ['alpha'], notFound: [], failed: [] });
      for (const installed of global.installed) expect(existsSync(installed.path)).toBe(false);
      expect(existsSync(join(projectPath, 'SKILL.md'))).toBe(true);
      expect(readFileSync(join(projectPath, 'SKILL.md'), 'utf-8')).toBe(projectContent);
      expect(readFileSync(join(cwd, 'skills-lock.json'), 'utf-8')).toBe(projectLock);
      expect(evePaths.map((path) => readFileSync(join(path, 'alpha/SKILL.md'), 'utf-8'))).toEqual(
        eveContents
      );
      const lock = JSON.parse(
        readFileSync(join(process.env.XDG_STATE_HOME!, 'skills/.skill-lock.json'), 'utf-8')
      );
      expect(lock.skills.alpha).toBeUndefined();
    }
  );

  it.each(['eve', 'promptscript'])(
    'rejects global removal for project-only agent %s without changing either scope',
    async (agent) => {
      const project = await api.installSkills(source, {
        cwd,
        skills: ['alpha'],
        agents: [agent],
        mode: 'copy',
      });
      const global = await api.installSkills(source, {
        cwd,
        scope: 'global',
        skills: ['alpha'],
        agents: ['universal'],
        mode: 'copy',
      });
      const paths = [
        join(project.installed[0]!.path, 'SKILL.md'),
        join(global.installed[0]!.path, 'SKILL.md'),
        join(cwd, 'skills-lock.json'),
        join(process.env.XDG_STATE_HOME!, 'skills/.skill-lock.json'),
      ];
      const before = paths.map((path) => readFileSync(path, 'utf-8'));

      await expectCode(
        api.removeSkills(['alpha'], { cwd, scope: 'global', agents: [agent] }),
        'SKILLS_NO_TARGET_AGENTS'
      );

      expect(paths.map((path) => readFileSync(path, 'utf-8'))).toEqual(before);
    }
  );

  it('reports the installed target when an agent shares the canonical skills directory', async () => {
    const canonical = join(cwd, '.agents', 'skills');
    mkdirSync(canonical, { recursive: true });
    symlinkSync(canonical, join(cwd, '.claude', 'skills'), 'junction');
    const agents = ['claude-code'];
    const { installed } = await api.installSkills(source, {
      cwd,
      agents,
      skills: ['alpha'],
      mode: 'symlink',
    });
    expect(installed).toHaveLength(1);
    const target = installed[0]!;
    expect(target.mode).toBe('symlink');

    const { skills } = await api.listSkills({ cwd, scope: 'project', agents });
    expect(skills[0]?.targets).toEqual([
      { ...target, canonicalPath: realpathSync.native(join(canonical, 'alpha')) },
    ]);
  });

  it('keeps project and global lock state and Git provenance separate', async () => {
    const repo = gitRepo(source);
    const project = await api.installSkills(repo.url, {
      cwd,
      skills: ['beta'],
      agents: ['claude-code'],
      mode: 'copy',
      ref: repo.sha,
    });
    expect(project.failed).toEqual([]);
    const global = await api.installSkills(source, {
      cwd,
      scope: 'global',
      agents: ['claude-code'],
      mode: 'copy',
    });
    expect(global.failed).toEqual([]);
    rmSync(global.installed.find(({ skill }) => skill === 'alpha')!.path, { recursive: true });
    writeSkill(join(cwd, '.claude', 'skills'), 'alpha');

    const { skills } = await api.listSkills({ cwd });
    expect(skills.map(({ name, scope, status }) => `${scope}:${name}:${status}`).sort()).toEqual([
      'global:alpha:missing',
      'global:beta:tracked',
      'project:alpha:untracked',
      'project:beta:tracked',
    ]);
    expect(skills.find(({ scope, name }) => scope === 'project' && name === 'beta')?.lock).toEqual({
      sourceType: 'git',
      ref: repo.sha,
      commit: repo.sha,
    });
  });

  it.each(['universal', 'promptscript'])(
    'reports the shared skill placement requested for %s',
    async (agent) => {
      const result = await api.installSkills(source, {
        cwd,
        skills: ['alpha'],
        agents: [agent],
        mode: 'copy',
      });

      const { skills } = await api.listSkills({ cwd, scope: 'project', agents: [agent] });
      expect(skills.find(({ name }) => name === 'alpha')?.targets).toEqual(result.installed);
    }
  );

  it('keeps the agent attribution when multiple agents read one copy', async () => {
    mkdirSync(join(cwd, '.trae'));
    await api.installSkills(source, { cwd, skills: ['alpha'], agents: ['trae'], mode: 'copy' });
    const { skills } = await api.listSkills({ cwd, scope: 'project' });
    const alpha = skills.find(({ name }) => name === 'alpha')!;
    expect(alpha.agents).toEqual(['trae']);
    expect(alpha.targets.map(({ agent }) => agent).sort()).toEqual(['trae', 'trae-cn']);

    mkdirSync(join(process.env.HOME!, '.trae'));
    mkdirSync(join(process.env.HOME!, '.trae-cn'));
    const both = await api.listSkills({ cwd, scope: 'project', agents: ['trae', 'trae-cn'] });
    const shared = both.skills.find(({ name }) => name === 'alpha')!;
    expect(shared.agents).toEqual(['trae', 'trae-cn']);
    expect(shared.targets.map(({ agent }) => agent).sort()).toEqual(['trae', 'trae-cn']);
  });

  it('reports both targets when the shared skills directory links to a physical agent copy', async () => {
    const agentDir = join(cwd, '.claude', 'skills');
    const sharedDir = join(cwd, '.agents', 'skills');
    mkdirSync(agentDir);
    mkdirSync(join(cwd, '.agents'));
    mkdirSync(join(process.env.HOME!, '.codex'));
    symlinkSync(agentDir, sharedDir, 'junction');
    const { installed } = await api.installSkills(source, {
      cwd,
      agents: ['claude-code'],
      skills: ['alpha'],
      mode: 'copy',
    });
    expect(installed).toHaveLength(1);
    expect(installed[0]?.mode).toBe('copy');

    for (const agents of [undefined, ['codex', 'claude-code']]) {
      const { skills } = await api.listSkills({ cwd, agents, scope: 'project' });
      expect(skills[0]?.targets).toHaveLength(2);
      expect(skills[0]?.targets).toContainEqual(installed[0]);
      expect(skills[0]?.targets).toContainEqual({
        skill: 'alpha',
        agent: 'codex',
        scope: 'project',
        path: join(sharedDir, 'alpha'),
        mode: 'symlink',
        canonicalPath: realpathSync.native(join(agentDir, 'alpha')),
      });
    }
  });

  it('lists installed skills with their lock source, then removes them', async () => {
    await api.installSkills(source, { cwd, agents: ['claude-code'] });

    const listed = await api.listSkills({ cwd, scope: 'project' });
    expect(listed.skills.map((skill) => [skill.name, skill.scope]).sort()).toEqual([
      ['alpha', 'project'],
      ['beta', 'project'],
    ]);
    expect(listed.skills[0]!.source).toBe(source);

    const removed = await api.removeSkills(['alpha', 'nope'], { cwd });
    expect(removed).toEqual({ removed: ['alpha'], notFound: ['nope'], failed: [] });
    expect(existsSync(join(cwd, '.agents/skills/alpha'))).toBe(false);
    expect(existsSync(join(cwd, '.claude/skills/alpha'))).toBe(false);
    const lock = JSON.parse(readFileSync(join(cwd, 'skills-lock.json'), 'utf-8'));
    expect(Object.keys(lock.skills)).toEqual(['beta']);

    const rest = await api.removeSkills(['*'], { cwd });
    expect(rest.removed).toEqual(['beta']);
    expect((await api.listSkills({ cwd, scope: 'project' })).skills).toEqual([]);
  });

  it("removes only lock-tracked skills for '*' and warns about untracked dirs (#604)", async () => {
    await api.installSkills(source, { cwd, skills: ['alpha'], agents: ['claude-code'] });
    const mine = join(cwd, '.agents/skills/mine');
    mkdirSync(mine, { recursive: true });
    writeFileSync(join(mine, 'SKILL.md'), '---\nname: mine\ndescription: mine\n---\n');
    const warnings: string[] = [];

    const removed = await api.removeSkills(['*'], {
      cwd,
      onWarning: (warning) => warnings.push(warning.code),
    });

    expect(removed.removed).toEqual(['alpha']);
    expect(existsSync(join(mine, 'SKILL.md'))).toBe(true);
    expect(warnings).toEqual(['SKILLS_REMOVE_UNTRACKED_SKIPPED']);
  });

  it("keeps a user's plain agent directory that is not an installed copy (#1771)", async () => {
    await api.installSkills(source, { cwd, skills: ['alpha'], agents: ['claude-code'] });
    const mine = join(cwd, 'data/skills/alpha');
    mkdirSync(mine, { recursive: true });
    writeFileSync(join(mine, 'SKILL.md'), '---\nname: alpha\ndescription: mine\n---\n');
    const warnings: string[] = [];

    const removed = await api.removeSkills(['alpha'], {
      cwd,
      onWarning: (warning) => warnings.push(warning.code),
    });

    expect(removed.removed).toEqual(['alpha']);
    expect(existsSync(join(mine, 'SKILL.md'))).toBe(true);
    expect(existsSync(join(cwd, '.agents/skills/alpha'))).toBe(false);
    expect(warnings).toEqual(['SKILLS_REMOVE_UNMANAGED_DIR_KEPT']);
  });
});

/** Commit `source` as a git repository and return its file:// URL and commit SHA. */
function gitRepo(dir: string): { url: string; sha: string } {
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd: dir,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  git('init', '-q');
  git('add', '.');
  git('commit', '-q', '-m', 'skills');
  return { url: pathToFileURL(dir).href, sha: git('rev-parse', 'HEAD').trim() };
}

const unixOnly = it.skipIf(process.platform === 'win32');

describe('skill paths and duplicate names', () => {
  it('reports each skill path and the other folders declaring its name', async () => {
    writeSkill(join(source, '.claude', 'skills'), 'alpha');
    const handle = await api.resolveSource(source, { cwd });
    const alpha = handle.skills.find((skill) => skill.name === 'alpha')!;
    const beta = handle.skills.find((skill) => skill.name === 'beta')!;
    expect(alpha).toMatchObject({ path: 'skills/alpha', duplicates: ['.claude/skills/alpha'] });
    expect(beta.path).toBe('skills/beta');
    expect(beta.duplicates).toBeUndefined();
    expect(handle.skills.filter((skill) => skill.name === 'alpha')).toHaveLength(1);

    // The first definition wins by default; `duplicates: 'error'` refuses it.
    const result = await api.installSkills(handle, { cwd, skills: ['alpha'], agents: ['cursor'] });
    expect(result.installed.map((t) => t.skill)).toEqual(['alpha']);
    await expectCode(
      api.installSkills(handle, { cwd, skills: ['alpha'], duplicates: 'error' }),
      'SKILLS_DUPLICATE_SKILL_NAME'
    );
    await expectCode(
      api.installSkills(handle, { cwd, config: { duplicates: 'error' } }),
      'SKILLS_DUPLICATE_SKILL_NAME'
    );
    // Selecting only unambiguous skills is fine in strict mode.
    await api.installSkills(handle, {
      cwd,
      skills: ['beta'],
      agents: ['cursor'],
      duplicates: 'error',
    });
    await handle.dispose();
  });

  it('keeps a skill whose folder the other scope also locks when cwd is home', async () => {
    const home = process.env.HOME!;
    const agents = ['universal'];
    writeSkill(join(source, 'skills'), 'Code Review');
    await api.installSkills(source, { cwd: home, agents, skills: ['Code Review'] });
    await api.installSkills(source, {
      cwd: home,
      scope: 'global',
      agents,
      skills: ['beta'],
      rename: { beta: 'code-review' },
    });

    await expectCode(
      api.removeSkills(['Code Review'], { cwd: home }),
      'SKILLS_INSTALL_NAME_COLLISION'
    );
    await expectCode(
      api.removeSkills(['code-review'], { cwd, scope: 'global' }),
      'SKILLS_INSTALL_NAME_COLLISION'
    );
    expect(existsSync(join(home, '.agents/skills/code-review/SKILL.md'))).toBe(true);
  });

  it('rejects colliding skill names against tracked skills and isolates lockfile: false', async () => {
    writeSkill(join(source, 'skills'), 'Code Review');
    const agents = ['universal'];
    await api.installSkills(source, { cwd, agents, skills: ['Code Review'] });
    const file = join(cwd, '.agents/skills/code-review/SKILL.md');
    const lockPath = join(cwd, 'skills-lock.json');
    const beforeFile = readFileSync(file, 'utf8');
    const beforeLock = readFileSync(lockPath, 'utf8');

    await expectCode(
      api.installSkills(source, {
        cwd,
        agents,
        skills: ['beta'],
        rename: { beta: 'code-review' },
      }),
      'SKILLS_INSTALL_NAME_COLLISION'
    );
    expect(readFileSync(file, 'utf8')).toBe(beforeFile);
    expect(readFileSync(lockPath, 'utf8')).toBe(beforeLock);

    writeSkill(join(source, 'skills'), 'code-review');
    writeFileSync(lockPath, '{not valid json');

    const ok = await api.installSkills(source, {
      cwd,
      agents,
      skills: ['alpha'],
      lockfile: false,
    });
    expect(ok.installed.map((target) => target.skill)).toEqual(['alpha']);

    await expectCode(
      api.installSkills(source, {
        cwd,
        agents,
        skills: ['Code Review', 'code-review'],
        lockfile: false,
      }),
      'SKILLS_INSTALL_NAME_COLLISION'
    );
    expect(readFileSync(file, 'utf8')).toBe(beforeFile);
    expect(readFileSync(lockPath, 'utf8')).toBe('{not valid json');
  });

  it.each(['string', 'handle'] as const)(
    'rejects a renamed duplicate before writing when given a source %s',
    async (kind) => {
      writeSkill(join(source, '.claude', 'skills'), 'alpha');
      const handle = kind === 'handle' ? await api.resolveSource(source, { cwd }) : undefined;
      try {
        await expectCode(
          api.installSkills(handle ?? source, {
            cwd,
            skills: ['alpha'],
            rename: { alpha: 'gamma' },
            agents: ['claude-code'],
            duplicates: 'error',
          }),
          'SKILLS_DUPLICATE_SKILL_NAME'
        );
        expect(existsSync(join(cwd, '.agents'))).toBe(false);
        expect(existsSync(join(cwd, '.claude', 'skills'))).toBe(false);
        expect(existsSync(join(cwd, 'skills-lock.json'))).toBe(false);
      } finally {
        await handle?.dispose();
      }
    }
  );
});

describe('symlinks', () => {
  unixOnly('rejects skills containing symlinks only when asked to', async () => {
    writeFileSync(join(source, 'skills', 'alpha', 'notes.md'), 'notes');
    symlinkSync('notes.md', join(source, 'skills', 'alpha', 'link.md'));

    await expectCode(
      api.installSkills(source, { cwd, skills: ['alpha'], symlinks: 'reject' }),
      'SKILLS_SKILL_CONTAINS_SYMLINKS'
    );
    expect(existsSync(join(cwd, '.agents'))).toBe(false);

    // Skills without symlinks install in strict mode; the default follows links.
    await api.installSkills(source, {
      cwd,
      skills: ['beta'],
      agents: ['cursor'],
      symlinks: 'reject',
    });
    await api.installSkills(source, { cwd, skills: ['alpha'], agents: ['cursor'] });
    expect(readFileSync(join(cwd, '.agents/skills/alpha/link.md'), 'utf-8')).toBe('notes');
  });
});

describe('git sources', { timeout: 30000 }, () => {
  it('keeps the API silent when a GitHub rate limit forces a clone', async () => {
    const sourceName = 'https://github.com/vercel-labs/agent-skills';
    const repo = gitRepo(source);
    const blob = await import('../src/sources/blob.ts');
    const git = await import('../src/sources/git.ts');
    const { cloneRepo } = git;
    vi.spyOn(blob, 'fetchRepoInfo').mockResolvedValue(null);
    vi.spyOn(blob, 'tryBlobInstall').mockImplementation(async (_, options) => {
      options?.onFallback?.({ reason: 'rate-limited' });
      return null;
    });
    vi.spyOn(git, 'cloneRepo').mockImplementation(() => cloneRepo(repo.url));
    vi.stubEnv('GITHUB_TOKEN', undefined);
    vi.stubEnv('GH_TOKEN', undefined);
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    try {
      const handle = await api.resolveSource(sourceName, { cwd });
      await handle.dispose();
      expect(handle.source.commit).toBe(repo.sha);

      const onWarning = vi.fn();
      const result = await api.installSkills(sourceName, {
        cwd,
        agents: ['universal'],
        skills: ['alpha'],
        onWarning,
      });
      expect(result.installed).toMatchObject([{ skill: 'alpha' }]);
      expect(onWarning).not.toHaveBeenCalled();
      expect(stdout).not.toHaveBeenCalled();
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });

  it('enforces Git verification on direct sources and previously opened handles', async () => {
    const repo = gitRepo(source);
    const handle = await api.resolveSource(repo.url, { cwd });
    try {
      const options = { cwd, agents: ['universal'], git: { minimumAge: 60 } };
      await expectCode(api.installSkills(repo.url, options), 'SKILLS_VERIFICATION_UNSUPPORTED');
      await expectCode(api.installSkills(handle, options), 'SKILLS_VERIFICATION_UNSUPPORTED');
    } finally {
      await handle.dispose();
    }
  });

  it('defers tempDir cleanup when handle.dispose() is called during an in-flight install', async () => {
    const repo = gitRepo(source);
    const handle = await api.resolveSource(repo.url, { cwd });
    let disposePromise: Promise<void> | undefined;
    let secondInstallPromise: Promise<unknown> | undefined;

    const result = await api.installSkills(handle, {
      cwd,
      agents: ['universal'],
      skills: ['alpha'],
      onProgress(event) {
        if (event.type === 'install:start') {
          disposePromise = handle.dispose();
          secondInstallPromise = api
            .installSkills(handle, { cwd, agents: ['universal'], skills: ['alpha'] })
            .then(
              () => undefined,
              (err) => err
            );
        }
      },
    });

    await disposePromise;
    const secondInstallError = await secondInstallPromise;
    expect(result.failed).toEqual([]);
    expect(result.installed).toMatchObject([{ skill: 'alpha' }]);
    expect(api.diagnostics.SKILLS_SOURCE_DISPOSED.is(secondInstallError)).toBe(true);
  });

  it('classifies fetch failures and keeps the original error', async () => {
    const repo = gitRepo(source);
    await expectCode(
      api.resolveSource(repo.url, { cwd, ref: 'no-such-branch' }),
      'SKILLS_GIT_CLONE_FAILED'
    );

    const missing = pathToFileURL(join(root, 'missing-repo')).href;
    const error = await api.resolveSource(missing, { cwd }).catch((e: unknown) => e);
    // Git failures surface as the original diagnostic, not a wrapper.
    expect(api.diagnostics.SKILLS_GIT_CLONE_FAILED.is(error)).toBe(true);
  });

  it('updates .gitignore when gitignore is set to always via option or config', async () => {
    // Default ('auto') does not create .gitignore during installSkills()
    await api.installSkills(source, { cwd, skills: ['alpha'], agents: ['universal'] });
    expect(existsSync(join(cwd, '.gitignore'))).toBe(false);

    // Direct option `gitignore: 'always'` updates .gitignore
    await api.installSkills(source, {
      cwd,
      skills: ['alpha'],
      agents: ['claude-code', 'universal'],
      gitignore: 'always',
    });
    expect(readFileSync(join(cwd, '.gitignore'), 'utf-8')).toBe(
      '# skills:start\n/.agents/skills/alpha\n/.claude/skills/alpha\n# skills:end\n'
    );

    // Loaded config `gitignore: always` composes cleanly too
    writeFileSync(join(cwd, 'skills.config.yaml'), 'gitignore: always\n');
    const { config } = await api.loadConfig({ cwd, global: false, env: false });
    await api.installSkills(source, {
      cwd,
      skills: ['beta'],
      agents: ['universal'],
      config,
    });
    expect(readFileSync(join(cwd, '.gitignore'), 'utf-8')).toBe(
      '# skills:start\n/.agents/skills/alpha\n/.agents/skills/beta\n/.claude/skills/alpha\n# skills:end\n'
    );
  });

  it('filters skills with exclude in installSkills(), unioning config.exclude and options.exclude', async () => {
    writeSkill(join(source, 'skills'), 'legacy-one');
    mkdirSync(join(source, 'skills', 'internal-secret'), { recursive: true });
    writeFileSync(
      join(source, 'skills', 'internal-secret', 'SKILL.md'),
      '---\nname: internal-secret\ndescription: Hidden\nmetadata:\n  internal: true\n---\n\n# Secret\n'
    );

    // Union of config.exclude (loaded from YAML) and options.exclude, including globs and internal skills
    writeFileSync(join(cwd, 'skills.config.yaml'), 'exclude:\n  - legacy-*\n');
    const { config } = await api.loadConfig({ cwd, global: false, env: false });

    const res = await api.installSkills(source, {
      cwd,
      agents: ['universal'],
      includeInternal: true,
      config,
      exclude: ['beta', 'internal-*'],
    });
    expect(res.installed.map((t) => t.skill)).toEqual(['alpha']);
    expect(existsSync(join(cwd, '.agents/skills/alpha/SKILL.md'))).toBe(true);
    expect(existsSync(join(cwd, '.agents/skills/beta'))).toBe(false);
    expect(existsSync(join(cwd, '.agents/skills/legacy-one'))).toBe(false);
    expect(existsSync(join(cwd, '.agents/skills/internal-secret'))).toBe(false);

    // Explicit options.skills are also filtered by exclude; excluding all skills writes nothing
    const emptyDir = join(root, 'empty-project');
    mkdirSync(emptyDir, { recursive: true });
    const progress: string[] = [];
    const handle = await api.resolveSource(source, { cwd: emptyDir });
    try {
      const allExcluded = await api.installSkills(handle, {
        cwd: emptyDir,
        skills: ['alpha', 'beta'],
        exclude: ['alpha', 'beta'],
        agents: ['universal'],
        onProgress: (e) => progress.push(e.type),
      });
      expect(Object.isFrozen(allExcluded)).toBe(true);
      expect(allExcluded.installed).toEqual([]);
      expect(allExcluded.skipped).toEqual([]);
      expect(allExcluded.failed).toEqual([]);
      expect(progress).toEqual(['install:start', 'install:done']);
      expect(existsSync(join(emptyDir, '.agents/skills'))).toBe(false);
      expect(existsSync(join(emptyDir, 'skills-lock.json'))).toBe(false);
    } finally {
      await handle.dispose();
    }

    // Still throws SKILLS_NO_MATCHING_SKILLS when a requested skill is absent even with exclude
    await expectCode(
      api.installSkills(source, {
        cwd,
        skills: ['alpha', 'does-not-exist'],
        exclude: ['alpha'],
        agents: ['universal'],
      }),
      'SKILLS_NO_MATCHING_SKILLS'
    );

    // Invalid exclude option or config.exclude throws SKILLS_INVALID_OPTION_VALUE
    await expectCode(
      api.installSkills(source, {
        cwd,
        agents: ['universal'],
        exclude: 'alpha' as unknown as string[],
      }),
      'SKILLS_INVALID_OPTION_VALUE'
    );
    await expectCode(
      api.installSkills(source, {
        cwd,
        agents: ['universal'],
        exclude: ['alpha', '   '],
      }),
      'SKILLS_INVALID_OPTION_VALUE'
    );
    await expectCode(
      api.installSkills(source, {
        cwd,
        agents: ['universal'],
        config: { exclude: [''] },
      }),
      'SKILLS_INVALID_OPTION_VALUE'
    );
  });

  it('validates and forwards git.submodules option and config per call without reading disk config', async () => {
    await expectCode(
      api.resolveSource(source, { cwd, git: 'invalid' as never }),
      'SKILLS_INVALID_OPTION_VALUE'
    );
    await expectCode(
      api.resolveSource(source, { cwd, git: { submodules: 'invalid' as never } }),
      'SKILLS_INVALID_OPTION_VALUE'
    );
    await expectCode(
      api.installSkills(source, {
        cwd,
        agents: ['universal'],
        config: { git: 'invalid' as never },
      }),
      'SKILLS_INVALID_OPTION_VALUE'
    );
    await expectCode(
      api.installSkills(source, {
        cwd,
        agents: ['universal'],
        config: { git: { submodules: 'invalid' as never } },
      }),
      'SKILLS_INVALID_OPTION_VALUE'
    );

    // Global YAML config on disk must not affect operational API calls implicitly.
    mkdirSync(join(process.env.XDG_CONFIG_HOME!, 'skills'), { recursive: true });
    writeFileSync(
      join(process.env.XDG_CONFIG_HOME!, 'skills', 'config.yaml'),
      'git:\n  submodules: all\n'
    );

    const cloneRepo = vi.fn(async () => source);
    const cleanupTempDir = vi.fn(async () => {});
    vi.doMock('../src/sources/git.ts', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../src/sources/git.ts')>()),
      cloneRepo,
      cleanupTempDir,
    }));
    vi.resetModules();
    const mocked: Api = await import('../src/index.ts');
    const { setSubmodulesPolicy } = await import('../src/sources/git.ts');
    setSubmodulesPolicy('all');

    const repoUrl = 'https://gitlab.com/acme/skills.git';

    // Default stays 'same-host' even with disk config and CLI runtime policy set to 'all'.
    const defaultHandle = await mocked.resolveSource(repoUrl, { cwd });
    await defaultHandle.dispose();
    expect(cloneRepo).toHaveBeenLastCalledWith(repoUrl, undefined, { submodules: 'same-host' });

    // Direct option and config option both forward 'all' for resolveSource().
    const directHandle = await mocked.resolveSource(repoUrl, {
      cwd,
      git: { submodules: 'all' },
    });
    await directHandle.dispose();
    expect(cloneRepo).toHaveBeenLastCalledWith(repoUrl, undefined, { submodules: 'all' });

    const configHandle = await mocked.resolveSource(repoUrl, {
      cwd,
      config: { git: { submodules: 'all' } },
    });
    await configHandle.dispose();
    expect(cloneRepo).toHaveBeenLastCalledWith(repoUrl, undefined, { submodules: 'all' });

    // installSkills() forwards direct option, config option, and call-option precedence over config.
    await mocked.installSkills(repoUrl, {
      cwd,
      skills: ['alpha'],
      agents: ['universal'],
      git: { submodules: 'all' },
    });
    expect(cloneRepo).toHaveBeenLastCalledWith(repoUrl, undefined, { submodules: 'all' });

    await mocked.installSkills(repoUrl, {
      cwd,
      skills: ['alpha'],
      agents: ['universal'],
      config: { git: { submodules: 'all' } },
    });
    expect(cloneRepo).toHaveBeenLastCalledWith(repoUrl, undefined, { submodules: 'all' });

    await mocked.installSkills(repoUrl, {
      cwd,
      skills: ['alpha'],
      agents: ['universal'],
      config: { git: { submodules: 'all' } },
      git: {},
    });
    expect(cloneRepo).toHaveBeenLastCalledWith(repoUrl, undefined, { submodules: 'all' });

    await mocked.installSkills(repoUrl, {
      cwd,
      skills: ['alpha'],
      agents: ['universal'],
      config: { git: { submodules: 'all' } },
      git: { submodules: 'same-host' },
    });
    expect(cloneRepo).toHaveBeenLastCalledWith(repoUrl, undefined, { submodules: 'same-host' });

    setSubmodulesPolicy(undefined);
  });

  it('installs only the skill selected by a well-known pack fragment', async () => {
    const skills = ['alpha', 'beta'].map((name) => ({
      name,
      description: name,
      files: ['SKILL.md'],
    }));
    const base = 'https://example.com/.well-known/agent-skills';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (new URL(String(url)).pathname === '/api/search') {
        return Response.json({ skills: [{ id: 'example.com/beta', source: 'https://example.com', name: 'beta' }] });
      }
      if (String(url) === `${base}/index.json`) return Response.json({ skills });
      const skill = skills.find(({ name }) => String(url) === `${base}/${name}/SKILL.md`);
      return skill
        ? new Response(`---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n`)
        : new Response(null, { status: 404 });
    });

    try {
      const { skills: [match] } = await api.searchSkills('beta');
      expect(match!.source).toBe('https://example.com#@beta');
      const result = await api.installSkills(match!.source, {
        cwd,
        agents: ['universal'],
        lockfile: false,
      });
      expect(result.installed.map((item) => item.skill)).toEqual(['beta']);
      expect(existsSync(join(cwd, '.agents/skills/alpha'))).toBe(false);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('configures wellKnown.maxIndexSize explicitly per call without reading disk config or env var', async () => {
    const skillMd = '---\nname: remote-skill\ndescription: Remote skill.\n---\n# Remote\n';
    const digest = `sha256:${createHash('sha256').update(skillMd).digest('hex')}`;
    const oversizedIndex = JSON.stringify({
      $schema: 'https://schemas.agentskills.io/discovery/0.2.0/schema.json',
      padding: 'x'.repeat(1024 * 1024),
      skills: [
        {
          name: 'remote-skill',
          type: 'skill-md',
          description: 'Remote skill.',
          url: '/skills/remote-skill/SKILL.md',
          digest,
        },
      ],
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const href = String(url);
      if (href === 'https://example.com/.well-known/agent-skills/index.json') {
        return new Response(oversizedIndex, { status: 200 });
      }
      if (href === 'https://example.com/skills/remote-skill/SKILL.md') {
        return new Response(skillMd, { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    try {
      // Neither disk config nor removed SKILLS_MAX_INDEX_SIZE env var applies implicitly.
      writeFileSync(join(cwd, 'skills.config.yaml'), 'wellKnown:\n  maxIndexSize: 8MiB\n');
      vi.stubEnv('SKILLS_MAX_INDEX_SIZE', '8MiB');

      await expectCode(
        api.resolveSource('https://example.com', { cwd }),
        'SKILLS_WELLKNOWN_INDEX_TOO_LARGE'
      );

      // Direct option on resolveSource
      const resolved = await api.resolveSource('https://example.com', {
        cwd,
        wellKnown: { maxIndexSize: '2MiB' },
      });
      expect(resolved.skills.map((s) => s.name)).toEqual(['remote-skill']);
      await resolved.dispose();

      // Config option on installSkills, plus call option overriding config
      const installedFromConfig = await api.installSkills('https://example.com', {
        cwd,
        agents: ['universal'],
        lockfile: false,
        config: { wellKnown: { maxIndexSize: 2 * 1024 * 1024 } },
      });
      expect(installedFromConfig.installed.map((t) => t.skill)).toEqual(['remote-skill']);

      await expectCode(
        api.installSkills('https://example.com', {
          cwd,
          agents: ['universal'],
          lockfile: false,
          config: { wellKnown: { maxIndexSize: '8MiB' } },
          wellKnown: { maxIndexSize: '512KiB' },
        }),
        'SKILLS_WELLKNOWN_INDEX_TOO_LARGE'
      );

      // Concurrent calls with different limits do not race on global state
      const [smallResult, largeResult] = await Promise.allSettled([
        api.resolveSource('https://example.com', {
          cwd,
          wellKnown: { maxIndexSize: '512KiB' },
        }),
        api.resolveSource('https://example.com', {
          cwd,
          wellKnown: { maxIndexSize: '2MiB' },
        }),
      ]);
      expect(smallResult.status).toBe('rejected');
      if (smallResult.status === 'rejected') {
        expect(api.diagnostics.SKILLS_WELLKNOWN_INDEX_TOO_LARGE.is(smallResult.reason)).toBe(true);
      }
      expect(largeResult.status).toBe('fulfilled');
      if (largeResult.status === 'fulfilled') {
        await largeResult.value.dispose();
      }

      // Invalid / over-cap values throw SKILLS_INVALID_OPTION_VALUE
      for (const bad of ['65MiB', 64 * 1024 * 1024 + 1, 0, -1, '8constructor']) {
        await expectCode(
          api.resolveSource('https://example.com', {
            cwd,
            wellKnown: { maxIndexSize: bad },
          }),
          'SKILLS_INVALID_OPTION_VALUE'
        );
      }
    } finally {
      vi.unstubAllEnvs();
      fetchSpy.mockRestore();
    }
  });
});

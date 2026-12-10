import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agents, getOpenClawGlobalSkillsDir } from './definitions.ts';

describe('agent definitions (lazy registry)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('performs zero filesystem I/O, homedir(), or platform() calls at module import time', async () => {
    vi.resetModules();
    const existsSyncSpy = vi.fn(() => false);
    const homedirSpy = vi.fn(() => '/mock-home');
    const platformSpy = vi.fn(() => 'linux');

    vi.doMock('fs', async (importOriginal) => ({
      ...(await importOriginal<typeof import('fs')>()),
      existsSync: existsSyncSpy,
    }));
    vi.doMock('os', async (importOriginal) => ({
      ...(await importOriginal<typeof import('os')>()),
      homedir: homedirSpy,
      platform: platformSpy,
    }));

    try {
      const mod = await import('./definitions.ts');

      expect(existsSyncSpy).not.toHaveBeenCalled();
      expect(homedirSpy).not.toHaveBeenCalled();
      expect(platformSpy).not.toHaveBeenCalled();

      // Reading static metadata and enumerating keys still avoids I/O and homedir()
      expect(Object.keys(mod.agents).length).toBe(mod.getAgentIds().length);
      expect(Object.hasOwn(mod.agents, 'openclaw')).toBe(true);
      expect('claude-code' in mod.agents).toBe(true);
      expect(mod.agents.openclaw.displayName).toBe('OpenClaw');
      expect(mod.agents.openclaw.skillsDir).toBe('skills');
      expect(existsSyncSpy).not.toHaveBeenCalled();
      expect(homedirSpy).not.toHaveBeenCalled();

      // Only reading globalSkillsDir resolves homedir / fs lazily
      expect(mod.agents.openclaw.globalSkillsDir).toBe(join('/mock-home', '.openclaw/skills'));
      expect(homedirSpy).toHaveBeenCalled();
      expect(existsSyncSpy).toHaveBeenCalled();
    } finally {
      vi.doUnmock('fs');
      vi.doUnmock('os');
    }
  });

  it('supports standard object reflection and caches AgentConfig instances per id', async () => {
    const { agents, getAgent, getAgentIds, isValidAgentId } = await import('./definitions.ts');

    const ids = getAgentIds();
    expect(Object.keys(agents)).toEqual(ids);
    expect(Object.values(agents).length).toBe(ids.length);
    expect(Object.entries(agents).length).toBe(ids.length);
    expect(Object.keys({ ...agents })).toEqual(ids);

    expect(isValidAgentId('claude-code')).toBe(true);
    expect(isValidAgentId('nonexistent-agent')).toBe(false);
    expect(Object.hasOwn(agents, 'nonexistent-agent')).toBe(false);
    expect('nonexistent-agent' in agents).toBe(false);
    expect(Reflect.get(agents, 'nonexistent-agent')).toBeUndefined();

    expect(agents['claude-code']).toBe(getAgent('claude-code'));
    expect(agents['claude-code']).toBe(agents['claude-code']);
  });

  it('resolves environment-dependent globalSkillsDir dynamically without re-importing', async () => {
    const { agents } = await import('./definitions.ts');

    const first = join(tmpdir(), 'dynamic-claude-1');
    const second = join(tmpdir(), 'dynamic-claude-2');
    vi.stubEnv('CLAUDE_CONFIG_DIR', first);
    expect(agents['claude-code'].globalSkillsDir).toBe(join(first, 'skills'));

    vi.stubEnv('CLAUDE_CONFIG_DIR', second);
    expect(agents['claude-code'].globalSkillsDir).toBe(join(second, 'skills'));

    const customXdg = join(tmpdir(), 'dynamic-xdg');
    vi.stubEnv('XDG_CONFIG_HOME', customXdg);
    expect(agents.opencode.globalSkillsDir).toBe(join(customXdg, 'opencode/skills'));
  });

  it('exposes declarative agent capability helpers cleanly', async () => {
    const {
      agents,
      getAgentSkillsDirMap,
      getAllSubagentSkillsDirs,
      getOwnCanonicalAgents,
      getSubagentAgents,
      getUseSupportedAgents,
      supportsGlobalInstall,
    } = await import('./definitions.ts');

    expect(supportsGlobalInstall('claude-code')).toBe(true);
    expect(supportsGlobalInstall('eve')).toBe(false);
    expect(supportsGlobalInstall('promptscript')).toBe(false);
    expect(getAgentSkillsDirMap(true).get('claude-code')).toBe(
      agents['claude-code'].globalSkillsDir
    );
    expect(getAgentSkillsDirMap(true).has('eve')).toBe(false);
    expect(getSubagentAgents()).toContain('eve');
    expect(getOwnCanonicalAgents()).toContain('eve');
    expect(getUseSupportedAgents()).toEqual(['claude-code', 'codex', 'sarvam-code']);
    expect(agents['claude-code'].useCommand).toBe('claude');
    expect(agents.replit.excludeFromFindSkills).toBe(true);

    const project = mkdtempSync(join(tmpdir(), 'skills-subagent-dirs-'));
    try {
      mkdirSync(join(project, 'agent', 'subagents', 'helper'), { recursive: true });
      expect(getAllSubagentSkillsDirs(project)).toEqual([
        {
          agent: 'eve',
          dir: join(project, 'agent', 'subagents', 'helper', 'skills'),
        },
      ]);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe('active agent profile resolution and detection', () => {
  const home = join(tmpdir(), 'skills-path-home');
  let root: string | undefined;

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.doUnmock('os');
    vi.resetModules();
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = undefined;
    }
  });

  function setEnv(vars: Record<string, string>) {
    vi.unstubAllEnvs();
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    for (const [k, v] of Object.entries(vars)) vi.stubEnv(k, v);
  }

  async function loadAgentsForPlatform(mockPlatform: NodeJS.Platform) {
    vi.resetModules();
    vi.doMock('os', async (importOriginal) => ({
      ...(await importOriginal<typeof import('os')>()),
      homedir: () => home,
      platform: () => mockPlatform,
    }));
    return (await import('./definitions.ts')).agents;
  }

  it('resolves OpenClaw OPENCLAW_STATE_DIR and OPENCLAW_HOME overrides', () => {
    const state = join(home, 'work');
    const alt = join(home, 'alternate');
    const cases: Array<[Record<string, string>, boolean, string]> = [
      [{ OPENCLAW_STATE_DIR: state }, true, join(state, 'skills')],
      [{ OPENCLAW_HOME: alt, OPENCLAW_STATE_DIR: ' ~/work ' }, true, join(alt, 'work', 'skills')],
      [{ OPENCLAW_STATE_DIR: './work' }, false, join(resolve('work'), 'skills')],
      [{ OPENCLAW_HOME: '~/alternate' }, false, join(alt, '.openclaw', 'skills')],
      [{ OPENCLAW_HOME: ' ' }, false, join(home, '.openclaw', 'skills')],
      [{ OPENCLAW_HOME: 'undefined' }, false, join(home, '.openclaw', 'skills')],
      [{ OPENCLAW_HOME: 'null' }, false, join(home, '.openclaw', 'skills')],
    ];
    for (const [env, exists, expected] of cases) {
      setEnv(env);
      expect(getOpenClawGlobalSkillsDir(home, () => exists)).toBe(expected);
    }
  });

  it('resolves Hermes home on POSIX and Windows with expansion and prototype safety', async () => {
    const local = join(home, 'Local');
    const override = join(home, 'profile');
    const posixAgents = await loadAgentsForPlatform('linux');
    const posixCases: Array<[Record<string, string>, string]> = [
      [{}, join(home, '.hermes')],
      [{ HERMES_DATA_DIR_SUFFIX: '-work' }, join(home, '.hermes-work')],
      [
        { HERMES_HOME: '$ROOT/${P}', ROOT: '~/profiles', P: 'work' },
        join(home, 'profiles', 'work'),
      ],
      [{ HERMES_HOME: '$UNSET/work' }, join('$UNSET', 'work')],
      [{ HERMES_HOME: '${toString}/work' }, join('${toString}', 'work')],
      [{ HERMES_HOME: './work' }, 'work'],
      [{ HERMES_HOME: '%P%/work', P: 'other' }, join('%P%', 'work')],
    ];
    for (const [env, expectedHome] of posixCases) {
      setEnv(env);
      expect(posixAgents['hermes-agent'].globalSkillsDir).toBe(join(expectedHome, 'skills'));
    }

    const winAgents = await loadAgentsForPlatform('win32');
    const winCases: Array<[Record<string, string>, string]> = [
      [{ LOCALAPPDATA: local, HERMES_DATA_DIR_SUFFIX: '-work' }, join(local, 'hermes-work')],
      [{ LOCALAPPDATA: ' ' }, join(home, 'AppData', 'Local', 'hermes')],
      [{ HERMES_HOME: ` ${override} `, HERMES_DATA_DIR_SUFFIX: '-work' }, override],
      [{ HERMES_HOME: '%LOCALAPPDATA%/work', LOCALAPPDATA: home }, join(home, 'work')],
      [{ HERMES_HOME: '%toString%/work' }, join('%toString%', 'work')],
    ];
    for (const [env, expectedHome] of winCases) {
      setEnv(env);
      expect(winAgents['hermes-agent'].globalSkillsDir).toBe(join(expectedHome, 'skills'));
    }
  });

  it('resolves Qwen Code QWEN_HOME without trimming or env expansion', () => {
    const cases: Array<[Record<string, string>, string]> = [
      [{}, join(home, '.qwen')],
      [{ QWEN_HOME: '' }, join(home, '.qwen')],
      [{ QWEN_HOME: ' ' }, resolve(' ')],
      [{ QWEN_HOME: '~' }, home],
      [{ QWEN_HOME: '~/work' }, join(home, 'work')],
      [{ QWEN_HOME: '~\\work' }, join(home, 'work')],
      [{ QWEN_HOME: '~other-user' }, resolve('~other-user')],
      [{ QWEN_HOME: './work' }, resolve('work')],
      [{ QWEN_HOME: '$P/work', P: 'other' }, resolve('$P/work')],
    ];
    for (const [env, expectedHome] of cases) {
      setEnv(env);
      expect(agents['qwen-code'].globalSkillsDir).toBe(join(expectedHome, 'skills'));
    }
  });

  it.each([
    { agent: 'openclaw', key: 'OPENCLAW_STATE_DIR', defaultDir: '.openclaw' },
    {
      agent: 'hermes-agent',
      key: 'HERMES_HOME',
      defaultDir: process.platform === 'win32' ? join('AppData', 'Local', 'hermes') : '.hermes',
    },
    { agent: 'qwen-code', key: 'QWEN_HOME', defaultDir: '.qwen' },
  ] as const)(
    '$agent detects only the active profile directory',
    async ({ agent, key, defaultDir }) => {
      root = mkdtempSync(join(tmpdir(), 'skills-profile-detection-'));
      const selected = join(root, 'active');
      vi.stubEnv('HOME', root);
      vi.stubEnv('USERPROFILE', root);
      vi.stubEnv(key, selected);
      mkdirSync(join(root, defaultDir), { recursive: true });

      expect(agents[agent].globalSkillsDir).toBe(join(selected, 'skills'));
      await expect(agents[agent].detectInstalled()).resolves.toBe(false);

      mkdirSync(selected);
      await expect(agents[agent].detectInstalled()).resolves.toBe(true);
    }
  );
});

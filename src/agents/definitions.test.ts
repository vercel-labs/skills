import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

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

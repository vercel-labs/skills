import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseUseOptions } from '../commands/use.ts';
import { discoverSkills } from '../skills/discovery.ts';
import { findSkillMdPaths } from '../sources/blob.ts';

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
      expect(mod.agents.openclaw.skillsDir).toBe('.agents/skills');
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
    expect(agents.universal.globalSkillsDir).toBe(join(customXdg, 'agents/skills'));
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

  it('registers universal and XDG-backed agents with expected global and discovery paths', async () => {
    const {
      AGENT_PROJECT_SKILL_DIRS,
      agents,
      getNonUniversalAgents,
      getUniversalAgents,
      getVisibleUniversalAgents,
      isUniversalAgent,
      readsCanonicalGlobally,
    } = await import('./definitions.ts');
    const home = homedir();

    // Universal agents: fx, zencoder, pi, sarvam-code, goose, kimi-code-cli, cline
    expect(agents.fx.skillsDir).toBe('.agents/skills');
    expect(agents.fx.globalSkillsDir).toBe(join(home, '.agents/skills'));
    expect(getUniversalAgents()).toContain('fx');
    expect(getVisibleUniversalAgents()).toContain('fx');
    expect(getNonUniversalAgents()).not.toContain('fx');

    expect(agents.zencoder.skillsDir).toBe('.agents/skills');
    expect(agents.zencoder.globalSkillsDir).toBe(join(home, '.agents/skills'));
    expect(isUniversalAgent('zencoder')).toBe(true);
    expect(readsCanonicalGlobally('zencoder')).toBe(true);
    expect(AGENT_PROJECT_SKILL_DIRS).toContain('.zencoder/skills');

    expect(agents.pi.skillsDir).toBe('.agents/skills');
    expect(agents.pi.globalSkillsDir).toBe(join(home, '.agents', 'skills'));
    expect(isUniversalAgent('pi')).toBe(true);
    expect(parseUseOptions(['vercel-labs/agent-skills', '--agent', 'pi']).errors).toEqual([]);

    expect(agents['sarvam-code'].skillsDir).toBe('.agents/skills');
    expect(agents['sarvam-code'].globalSkillsDir).toBe(join(home, '.agents', 'skills'));
    expect(isUniversalAgent('sarvam-code')).toBe(true);
    expect(parseUseOptions(['vercel-labs/agent-skills', '--agent', 'sarvam-code']).errors).toEqual(
      []
    );

    expect(agents.goose.skillsDir).toBe('.agents/skills');
    expect(agents.goose.globalSkillsDir).toBe(join(home, '.agents', 'skills'));
    expect(isUniversalAgent('goose')).toBe(true);
    expect(readsCanonicalGlobally('goose')).toBe(true);
    expect(AGENT_PROJECT_SKILL_DIRS).toContain('.goose/skills');

    expect(agents['qoder-cn'].skillsDir).toBe('.agents/skills');
    expect(agents['qoder-cn'].globalSkillsDir).toBe(join(home, '.agents', 'skills'));
    expect(isUniversalAgent('qoder-cn')).toBe(true);
    expect(readsCanonicalGlobally('qoder-cn')).toBe(true);
    expect(getVisibleUniversalAgents()).not.toContain('qoder-cn');
    expect(AGENT_PROJECT_SKILL_DIRS).toContain('.qoder/skills');

    expect('kimi-code-cli' in agents).toBe(true);
    expect('kimi-cli' in agents).toBe(false);
    expect(agents['kimi-code-cli'].globalSkillsDir).toBe(join(home, '.agents', 'skills'));
    expect(agents.cline.globalSkillsDir).toBe(join(home, '.agents', 'skills'));
    expect(agents.cursor.globalSkillsDir).toBe(join(home, '.agents', 'skills'));
    expect(agents['antigravity-cli'].globalSkillsDir).toBe(join(home, '.agents', 'skills'));
    expect(readsCanonicalGlobally('antigravity-cli')).toBe(true);
    expect(agents.antigravity.globalSkillsDir).toBe(join(home, '.gemini', 'config', 'skills'));
    expect(readsCanonicalGlobally('antigravity')).toBe(false);

    // XDG-backed universal fallback uses ~/.config across platforms, never Library/Preferences/AppData
    const universalDir = agents.universal.globalSkillsDir;
    expect(universalDir).toBe(join(home, '.config', 'agents', 'skills'));
    expect(universalDir).not.toContain('Library');
    expect(universalDir).not.toContain('Preferences');
    expect(universalDir).not.toContain('AppData');

    // Global-only universal agents read ~/.agents/skills globally while keeping native project paths
    const { getAgentBaseDir } = await import('./installer.ts');
    const cwd = join(tmpdir(), 'skills-global-only-universal');
    for (const [id, projectDir] of [
      ['forgecode', '.forge/skills'],
      ['jazz', '.jazz/skills'],
    ] as const) {
      expect(isUniversalAgent(id)).toBe(false);
      expect(readsCanonicalGlobally(id)).toBe(true);
      expect(getAgentBaseDir(id, true, cwd)).toBe(join(home, '.agents', 'skills'));
      expect(getAgentBaseDir(id, false, cwd)).toBe(join(cwd, projectDir));
    }

    // Local-only universal agents use .agents/skills locally and native dirs globally
    for (const id of ['cortex', 'hermes-agent', 'ona', 'openclaw'] as const) {
      expect(isUniversalAgent(id)).toBe(true);
      expect(readsCanonicalGlobally(id)).toBe(false);
    }

    // Replit has no filesystem global skills directory
    const { supportsGlobalInstall } = await import('./definitions.ts');
    expect(supportsGlobalInstall('replit')).toBe(false);
    expect(readsCanonicalGlobally('replit')).toBe(false);

    // Migrated legacy project skill directories remain discoverable
    for (const legacyDir of [
      '.augment/skills',
      '.autohand/skills',
      '.codestudio/skills',
      '.commandcode/skills',
      '.cortex/skills',
      '.crush/skills',
      '.devin/skills',
      '.grok/skills',
      '.hermes/skills',
      '.junie/skills',
      '.kimchi/skills',
      '.kiro/skills',
      '.mcpjam/skills',
      '.minimax/skills',
      '.mux/skills',
      '.ona/skills',
      '.openhands/skills',
      '.pochi/skills',
      '.posit/assistant/skills',
      '.qoder/skills',
      '.qwen/skills',
      '.reasonix/skills',
      '.roo/skills',
      '.rovodev/skills',
      '.tabnine/agent/skills',
      '.vibe/skills',
      '.windsurf/skills',
      '.zcode/skills',
    ]) {
      expect(AGENT_PROJECT_SKILL_DIRS).toContain(legacyDir);
    }
  });

  it('resolves OpenClaw global skills dir in fallback order (~/.openclaw -> ~/.clawdbot -> ~/.moltbot)', async () => {
    const { getOpenClawGlobalSkillsDir } = await import('./definitions.ts');
    const home = '/tmp/home';

    expect(
      getOpenClawGlobalSkillsDir(
        home,
        (p) =>
          p === join(home, '.openclaw') ||
          p === join(home, '.clawdbot') ||
          p === join(home, '.moltbot')
      )
    ).toBe(join(home, '.openclaw/skills'));
    expect(
      getOpenClawGlobalSkillsDir(
        home,
        (p) => p === join(home, '.clawdbot') || p === join(home, '.moltbot')
      )
    ).toBe(join(home, '.clawdbot/skills'));
    expect(getOpenClawGlobalSkillsDir(home, (p) => p === join(home, '.moltbot'))).toBe(
      join(home, '.moltbot/skills')
    );
    expect(getOpenClawGlobalSkillsDir(home, () => false)).toBe(join(home, '.openclaw/skills'));
  });

  it('detects ZCode, Kimchi, MiniMax Code, and Posit Assistant from documented paths and fallbacks', async () => {
    const {
      agents,
      isKimchiInstalled,
      isMiniMaxCodeInstalled,
      isPositAssistantInstalled,
      isZCodeInstalled,
    } = await import('./definitions.ts');
    const home = homedir();
    const fakeHome = '/tmp/home';

    expect(agents.zcode.skillsDir).toBe('.agents/skills');
    expect(agents.zcode.globalSkillsDir).toBe(join(home, '.agents', 'skills'));
    expect(isZCodeInstalled(fakeHome, (p) => p === join(fakeHome, '.zcode'))).toBe(true);
    expect(isZCodeInstalled(fakeHome, (p) => p === '/Applications/ZCode.app')).toBe(true);
    expect(isZCodeInstalled(fakeHome, () => false)).toBe(false);

    expect(agents.kimchi.skillsDir).toBe('.agents/skills');
    expect(agents.kimchi.globalSkillsDir).toBe(join(home, '.agents', 'skills'));
    expect(isKimchiInstalled(fakeHome, (p) => p === join(fakeHome, '.config', 'kimchi'))).toBe(
      true
    );
    expect(isKimchiInstalled(fakeHome, () => false)).toBe(false);

    expect(agents['minimax-code'].skillsDir).toBe('.agents/skills');
    expect(agents['minimax-code'].globalSkillsDir).toBe(join(home, '.agents', 'skills'));
    expect(isMiniMaxCodeInstalled(fakeHome, (p) => p === join(fakeHome, '.minimax'))).toBe(true);
    expect(isMiniMaxCodeInstalled(fakeHome, (p) => p === '/Applications/MiniMax Code.app')).toBe(
      true
    );
    expect(isMiniMaxCodeInstalled(fakeHome, () => false)).toBe(false);

    expect(agents['posit-assistant'].skillsDir).toBe('.agents/skills');
    expect(agents['posit-assistant'].globalSkillsDir).toBe(join(home, '.agents', 'skills'));
    expect(
      isPositAssistantInstalled(fakeHome, (p) => p === join(fakeHome, '.posit/assistant'))
    ).toBe(true);
    expect(isPositAssistantInstalled(fakeHome, (p) => p === join(fakeHome, '.positai'))).toBe(true);
    expect(isPositAssistantInstalled(fakeHome, () => false)).toBe(false);
  });

  it('detects Sarvam Code, Grok Build, and Rovo Dev from their home directories', async () => {
    const { agents } = await import('./definitions.ts');
    const temp = mkdtempSync(join(tmpdir(), 'skills-agent-homes-'));
    try {
      const sarvamHome = join(temp, 'sarvam');
      mkdirSync(sarvamHome);
      vi.stubEnv('SARVAM_HOME', sarvamHome);
      await expect(agents['sarvam-code'].detectInstalled()).resolves.toBe(true);
      vi.stubEnv('SARVAM_HOME', join(temp, 'missing-sarvam'));
      await expect(agents['sarvam-code'].detectInstalled()).resolves.toBe(false);

      const grokHome = join(temp, 'grok');
      mkdirSync(grokHome);
      vi.stubEnv('GROK_HOME', grokHome);
      expect(agents.grok.skillsDir).toBe('.agents/skills');
      expect(agents.grok.globalSkillsDir).toBe(join(homedir(), '.agents', 'skills'));
      await expect(agents.grok.detectInstalled()).resolves.toBe(true);
      vi.stubEnv('GROK_HOME', join(temp, 'missing-grok'));
      await expect(agents.grok.detectInstalled()).resolves.toBe(false);

      const home = join(temp, 'home');
      mkdirSync(home);
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      await expect(agents.rovodev.detectInstalled()).resolves.toBe(false);
      mkdirSync(join(home, '.rovo'));
      await expect(agents.rovodev.detectInstalled()).resolves.toBe(true);
      rmSync(join(home, '.rovo'), { recursive: true });
      mkdirSync(join(home, '.rovodev'));
      await expect(agents.rovodev.detectInstalled()).resolves.toBe(true);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it('discovers agent-specific skill directories on disk and in GitHub trees (kimchi, grok, minimax, posit)', async () => {
    const testDir = mkdtempSync(join(tmpdir(), 'skills-agent-discovery-'));
    const skillFile = (name: string) =>
      `---\nname: ${name}\ndescription: ${name} test skill\n---\n\n# ${name}\n`;
    try {
      const entries: Array<[string[], string]> = [
        [['.kimchi', 'skills', 'kimchi-skill'], 'kimchi-skill'],
        [['.grok', 'skills', 'team', 'review'], 'review'],
        [['.minimax', 'skills', 'minimax-skill'], 'minimax-skill'],
        [['.posit', 'assistant', 'skills', 'posit-skill'], 'posit-skill'],
        [['skills', 'standard-skill'], 'standard-skill'],
      ];
      for (const [segments, name] of entries) {
        const dir = join(testDir, ...segments);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'SKILL.md'), skillFile(name));
      }

      const discovered = await discoverSkills(testDir);
      expect(discovered.map((s) => s.name).sort()).toEqual([
        'kimchi-skill',
        'minimax-skill',
        'posit-skill',
        'review',
        'standard-skill',
      ]);

      const treePaths = findSkillMdPaths({
        sha: 'root-sha',
        branch: 'main',
        tree: [
          { path: '.kimchi/skills/kimchi-skill/SKILL.md', type: 'blob', sha: 's1' },
          { path: '.grok/skills/team/review/SKILL.md', type: 'blob', sha: 's2' },
          { path: '.minimax/skills/minimax-skill/SKILL.md', type: 'blob', sha: 's3' },
          { path: '.posit/assistant/skills/posit-skill/SKILL.md', type: 'blob', sha: 's4' },
          { path: 'skills/standard-skill/SKILL.md', type: 'blob', sha: 's5' },
        ],
      });
      expect(treePaths.sort()).toEqual([
        '.grok/skills/team/review/SKILL.md',
        '.kimchi/skills/kimchi-skill/SKILL.md',
        '.minimax/skills/minimax-skill/SKILL.md',
        '.posit/assistant/skills/posit-skill/SKILL.md',
        'skills/standard-skill/SKILL.md',
      ]);
    } finally {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('tightens AstrBot global and project-local detection to explicit AstrBot markers', async () => {
    const { isAstrBotInstalled, isAstrBotProjectInstalled } = await import('./definitions.ts');
    const cwd = '/tmp/project';
    const home = '/tmp/home';

    // Global/installed detection
    expect(
      isAstrBotInstalled(
        cwd,
        home,
        (p) => p === join(cwd, 'data') || p === join(cwd, 'data', '.gitkeep')
      )
    ).toBe(false);
    expect(isAstrBotInstalled(cwd, home, (p) => p === join(cwd, 'data', 'skills'))).toBe(false);
    vi.stubEnv('ASTRBOT_ROOT', '   ');
    expect(isAstrBotInstalled(cwd, home, () => false)).toBe(false);
    vi.stubEnv('ASTRBOT_ROOT', '/opt/astrbot');
    expect(isAstrBotInstalled(cwd, home, () => false)).toBe(true);
    expect(isAstrBotProjectInstalled(cwd, () => false)).toBe(false);
    vi.unstubAllEnvs();

    expect(isAstrBotInstalled(cwd, home, (p) => p === join(home, '.astrbot'))).toBe(true);
    expect(isAstrBotInstalled(cwd, home, (p) => p === join(cwd, 'astrbot'))).toBe(true);
    expect(isAstrBotInstalled(cwd, home, (p) => p === join(cwd, 'data', 'plugins'))).toBe(true);

    // Project-local markers only
    expect(isAstrBotProjectInstalled(cwd, (p) => p === join(cwd, 'data'))).toBe(false);
    expect(isAstrBotProjectInstalled(cwd, (p) => p === join(home, '.astrbot'))).toBe(false);
    expect(isAstrBotProjectInstalled(cwd, (p) => p === join(cwd, 'astrbot'))).toBe(true);
    expect(isAstrBotProjectInstalled(cwd, (p) => p === join(cwd, 'data', 'plugins'))).toBe(true);
  });
});

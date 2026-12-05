import { mkdirSync, rmSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('DeepSeek Harness agent support', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('uses the shared project and global roots that dsh discovers natively', async () => {
    const { agents } = await import('../src/agents/definitions.ts');

    // https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/skills.md
    expect(agents['deepseek-harness'].skillsDir).toBe('.agents/skills');
    expect(agents['deepseek-harness'].globalSkillsDir).toBe(join(homedir(), '.agents', 'skills'));
  });

  it('shows deepseek-harness in the main locked install section', async () => {
    const { getNonUniversalAgents, getUniversalAgents, getVisibleUniversalAgents } =
      await import('../src/agents/definitions.ts');

    expect(getUniversalAgents()).toContain('deepseek-harness');
    expect(getVisibleUniversalAgents()).toContain('deepseek-harness');
    expect(getNonUniversalAgents()).not.toContain('deepseek-harness');
  });

  it('detects DeepSeek Harness from its resolved home directory', async () => {
    const dshHome = join(tmpdir(), `dsh-home-${Date.now()}`);
    mkdirSync(dshHome);
    vi.stubEnv('DSH_HOME', dshHome);

    try {
      const { agents } = await import('../src/agents/definitions.ts');

      await expect(agents['deepseek-harness'].detectInstalled()).resolves.toBe(true);
    } finally {
      rmSync(dshHome, { recursive: true, force: true });
    }
  });

  it('returns false when the resolved DeepSeek Harness home does not exist', async () => {
    vi.stubEnv('DSH_HOME', join(tmpdir(), `missing-dsh-home-${Date.now()}`));

    const { agents } = await import('../src/agents/definitions.ts');

    await expect(agents['deepseek-harness'].detectInstalled()).resolves.toBe(false);
  });

  it('targets DSH_AGENTS_HOME for global installs', async () => {
    const dshAgentsHome = join(tmpdir(), `dsh-agents-${Date.now()}`);
    vi.stubEnv('DSH_AGENTS_HOME', dshAgentsHome);

    const { agents, readsCanonicalGlobally } = await import('../src/agents/definitions.ts');
    const { getAgentBaseDir } = await import('../src/agents/installer.ts');

    expect(agents['deepseek-harness'].globalSkillsDir).toBe(join(dshAgentsHome, 'skills'));
    expect(readsCanonicalGlobally('deepseek-harness')).toBe(false);
    expect(getAgentBaseDir('deepseek-harness', true)).toBe(join(dshAgentsHome, 'skills'));
  });

  it('accepts deepseek-harness as a valid --agent for skills use', async () => {
    const { parseUseOptions } = await import('../src/commands/use.ts');

    const result = parseUseOptions(['vercel-labs/agent-skills', '--agent', 'deepseek-harness']);

    expect(result.options.agent).toEqual(['deepseek-harness']);
    expect(result.errors).toEqual([]);
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { runCli } from '../src/utils/test-utils.ts';

const { info } = vi.hoisted(() => ({ info: vi.fn() }));
vi.mock('@clack/prompts', () => ({ log: { info } }));

import { agents } from '../src/agents/definitions.ts';
import { skipAgentsWithoutGlobalDir } from '../src/commands/add/targets.ts';
import { withGlobalSkillsDir } from '../src/commands/update/update.ts';
import type { AgentType } from '../src/types.ts';

// promptscript has no global skills directory; claude-code has one (#2533).
const detected: AgentType[] = ['claude-code', 'promptscript'];

describe('skipAgentsWithoutGlobalDir', () => {
  beforeEach(() => info.mockClear());

  it('fixture agents still differ in global support', () => {
    expect(agents['claude-code'].globalSkillsDir).toBeDefined();
    expect(agents.promptscript.globalSkillsDir).toBeUndefined();
  });

  it('skips detected agents without a global skills dir on a global install, with one notice', () => {
    expect(skipAgentsWithoutGlobalDir(detected, { global: true })).toEqual(['claude-code']);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith(
      `Skipping ${agents.promptscript.displayName}: no global skills directory`
    );
  });

  it('leaves project installs alone', () => {
    expect(skipAgentsWithoutGlobalDir(detected, { global: false })).toEqual(detected);
    expect(info).not.toHaveBeenCalled();
  });

  it('keeps agents named with --agent, so their error stays visible', () => {
    expect(skipAgentsWithoutGlobalDir(detected, { global: true, agent: detected })).toEqual(
      detected
    );
    expect(info).not.toHaveBeenCalled();
  });

  it("skips them with --agent '*', which names no agent", () => {
    expect(skipAgentsWithoutGlobalDir(detected, { global: true, agent: ['*'] })).toEqual([
      'claude-code',
    ]);
    expect(info).toHaveBeenCalledTimes(1);
  });

  it('keeps the selection when no agent supports a global install', () => {
    expect(skipAgentsWithoutGlobalDir(['promptscript'], { global: true })).toEqual([
      'promptscript',
    ]);
    expect(info).not.toHaveBeenCalled();
  });
});

describe('global add run inside an AI agent', () => {
  // Runs `add -g -y` as Claude Code would, with ~/.claude as the only agent folder.
  function addInsideAgent(agentArgs: string[]) {
    const root = mkdtempSync(join(tmpdir(), 'skills-global-agent-skip-'));
    const home = join(root, 'home');
    const skillDir = join(root, 'source', 'probe-skill');
    mkdirSync(join(home, '.claude'), { recursive: true });
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: probe-skill\ndescription: Probe\n---\n');
    const result = runCli(['add', join(root, 'source'), '-g', '-y', ...agentArgs], root, {
      HOME: home,
      USERPROFILE: home,
      AI_AGENT: 'claude-code',
    });
    return { root, home, result };
  }

  it('skips PromptScript, which it adds by default, without a failure', () => {
    const { root, home, result } = addInsideAgent([]);
    try {
      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain('Failed to install');
      expect(result.stdout).not.toContain('does not support global skill installation');
      expect(existsSync(join(home, '.agents', 'skills', 'probe-skill', 'SKILL.md'))).toBe(true);
      expect(existsSync(join(home, '.claude', 'skills', 'probe-skill'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('still reports the error for PromptScript named with --agent', () => {
    const { root, result } = addInsideAgent(['-a', 'claude-code', 'promptscript']);
    try {
      expect(result.stdout).toContain('PromptScript does not support global skill installation');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('withGlobalSkillsDir (update -g placement)', () => {
  it('drops agents without a global skills dir', () => {
    expect(withGlobalSkillsDir(detected)).toEqual(['claude-code']);
  });

  it('keeps the selection when no agent supports a global install', () => {
    expect(withGlobalSkillsDir(['promptscript'])).toEqual(['promptscript']);
  });
});

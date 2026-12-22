import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { detectAgents, installSkills, listSkills, removeSkills } from '../src/index.ts';

const skillName = 'profile-probe';
const manifest = `---\nname: ${skillName}\ndescription: Active profile test\n---\nTest skill.\n`;
const inactiveManifest = manifest.replace('Test skill.', 'Keep the inactive profile.');
const isWin = process.platform === 'win32';

const cases = [
  {
    agent: 'openclaw',
    defaultDir: '.openclaw',
    profileDir: 'work/openclaw',
    envKey: 'OPENCLAW_STATE_DIR',
  },
  {
    agent: 'minara',
    defaultDir: '.minara',
    profileDir: 'work/minara',
    envKey: 'MINARA_DATA_DIR',
  },
  {
    agent: 'hermes-agent',
    defaultDir: isWin ? 'AppData/Local/hermes' : '.hermes',
    profileDir: isWin ? 'AppData/Local/hermes-work' : '.hermes-work',
    envKey: 'HERMES_DATA_DIR_SUFFIX',
  },
] as const;

describe('global skills in active agent profiles', () => {
  let root: string;
  let home: string;
  let source: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'skills-agent-profile-'));
    home = join(root, 'home');
    source = join(root, 'source');
    mkdirSync(home, { recursive: true });
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, 'SKILL.md'), manifest);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('DISABLE_TELEMETRY', '1');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it.each(cases)(
    '$agent installs, lists, and removes in the active profile without touching the default profile',
    async ({ agent, defaultDir, profileDir, envKey }) => {
      const activeDir = join(home, profileDir, 'skills', skillName);
      const inactiveDir = join(home, defaultDir, 'skills', skillName);
      mkdirSync(inactiveDir, { recursive: true });
      writeFileSync(join(inactiveDir, 'SKILL.md'), inactiveManifest);
      vi.stubEnv(envKey, envKey === 'HERMES_DATA_DIR_SUFFIX' ? '-work' : join(home, profileDir));

      const opts = { cwd: root, scope: 'global' as const, agents: [agent] };
      expect((await installSkills(source, opts)).failed).toEqual([]);
      expect(readFileSync(join(activeDir, 'SKILL.md'), 'utf-8')).toBe(manifest);
      expect(readFileSync(join(inactiveDir, 'SKILL.md'), 'utf-8')).toBe(inactiveManifest);

      const listed = await listSkills(opts);
      expect(listed.skills).toEqual([
        expect.objectContaining({ name: skillName, agents: expect.arrayContaining([agent]) }),
      ]);

      expect((await removeSkills([skillName], opts)).failed).toEqual([]);
      expect(existsSync(activeDir)).toBe(false);
      expect(readFileSync(join(inactiveDir, 'SKILL.md'), 'utf-8')).toBe(inactiveManifest);
    }
  );

  it('qwen-code detects QWEN_HOME and installs globally into ~/.agents/skills without touching ~/.qwen', async () => {
    const activeHome = join(home, 'work', 'qwen');
    const inactiveDir = join(home, '.qwen', 'skills', skillName);
    const universalDir = join(home, '.agents', 'skills', skillName);
    mkdirSync(inactiveDir, { recursive: true });
    writeFileSync(join(inactiveDir, 'SKILL.md'), inactiveManifest);
    vi.stubEnv('QWEN_HOME', activeHome);

    expect((await detectAgents({ cwd: root })).agents.map((a) => a.id)).not.toContain('qwen-code');
    mkdirSync(activeHome, { recursive: true });
    expect((await detectAgents({ cwd: root })).agents.map((a) => a.id)).toContain('qwen-code');

    const opts = { cwd: root, scope: 'global' as const, agents: ['qwen-code'] };
    expect((await installSkills(source, opts)).failed).toEqual([]);
    expect(readFileSync(join(universalDir, 'SKILL.md'), 'utf-8')).toBe(manifest);
    expect(readFileSync(join(inactiveDir, 'SKILL.md'), 'utf-8')).toBe(inactiveManifest);

    expect((await removeSkills([skillName], opts)).failed).toEqual([]);
    expect(existsSync(universalDir)).toBe(false);
    expect(readFileSync(join(inactiveDir, 'SKILL.md'), 'utf-8')).toBe(inactiveManifest);
  });
});

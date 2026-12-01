/**
 * Antigravity uses .agents/skills inside a workspace, but outside one it reads
 * global skills only from ~/.gemini/config/skills. A global install must put the
 * skill there, in copy mode (Antigravity alone) and in symlink mode (Antigravity
 * beside other agents), and must leave agents that read ~/.agents/skills alone.
 */
import { describe, it, expect } from 'vitest';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join, resolve, dirname } from 'path';
import { runCli } from '../src/test-utils.ts';
import { readsCanonicalGlobally } from '../src/agents.ts';

function makeSkill(root: string): string {
  const dir = join(root, 'source', 'probe-skill');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: probe-skill\ndescription: Probe\n---\nBody\n');
  return dir;
}

/**
 * Runs a global `add -y`. With agentArgs it passes `-a`; without, the CLI picks
 * the agents it detects from the folders in homeDirs.
 */
function install(
  agentArgs: string[],
  homeDirs: string[] = [],
  homeFiles: Record<string, string> = {}
) {
  const root = mkdtempSync(join(tmpdir(), 'skills-antigravity-'));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  for (const dir of homeDirs) mkdirSync(join(home, dir), { recursive: true });
  for (const [relPath, content] of Object.entries(homeFiles)) {
    const fullPath = join(home, relPath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content);
  }
  const agentFlag = agentArgs.length > 0 ? ['-a', ...agentArgs] : [];
  const result = runCli(['add', makeSkill(root), '-g', '-y', ...agentFlag], root, {
    HOME: home,
  });
  return { root, home, result };
}

describe('Antigravity global install', () => {
  it('does not read the canonical directory globally', () => {
    expect(readsCanonicalGlobally('antigravity')).toBe(false);
    expect(readsCanonicalGlobally('antigravity-cli')).toBe(false);
    expect(readsCanonicalGlobally('codex')).toBe(true);
    expect(readsCanonicalGlobally('github-copilot')).toBe(true);
  });

  it('copies into ~/.gemini/config/skills when installed alone', () => {
    const { root, home, result } = install(['antigravity-cli']);
    try {
      expect(result.exitCode).toBe(0);
      const target = join(home, '.gemini', 'config', 'skills', 'probe-skill');
      expect(existsSync(join(target, 'SKILL.md'))).toBe(true);
      expect(lstatSync(target).isSymbolicLink()).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('links ~/.gemini/config/skills to the canonical copy beside other agents', () => {
    const { root, home, result } = install(['antigravity', 'codex', 'claude-code']);
    try {
      expect(result.exitCode).toBe(0);
      const canonical = join(home, '.agents', 'skills', 'probe-skill');
      const link = join(home, '.gemini', 'config', 'skills', 'probe-skill');
      expect(existsSync(join(canonical, 'SKILL.md'))).toBe(true);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(resolve(dirname(link), readlinkSync(link))).toBe(canonical);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('links ~/.gemini/config/skills when the only other agents read ~/.agents/skills', () => {
    const { root, home, result } = install(['antigravity', 'codex']);
    try {
      expect(result.exitCode).toBe(0);
      const canonical = join(home, '.agents', 'skills', 'probe-skill');
      const link = join(home, '.gemini', 'config', 'skills', 'probe-skill');
      expect(existsSync(join(canonical, 'SKILL.md'))).toBe(true);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(resolve(dirname(link), readlinkSync(link))).toBe(canonical);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not install for Antigravity when it was neither requested nor detected', () => {
    const { root, home } = install([], ['.claude']);
    try {
      expect(existsSync(join(home, '.agents', 'skills', 'probe-skill', 'SKILL.md'))).toBe(true);
      expect(existsSync(join(home, '.claude', 'skills', 'probe-skill'))).toBe(true);
      expect(existsSync(join(home, '.gemini', 'config', 'skills'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('installs for Antigravity when it is detected', () => {
    const { root, home } = install([], ['.claude', '.gemini/antigravity']);
    try {
      const link = join(home, '.gemini', 'config', 'skills', 'probe-skill');
      expect(existsSync(join(link, 'SKILL.md'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('installs for Antigravity when ~/.gemini/antigravity-ide exists', () => {
    const { root, home, result } = install([], ['.claude', '.gemini/antigravity-ide']);
    try {
      expect(result.exitCode).toBe(0);
      const link = join(home, '.gemini', 'config', 'skills', 'probe-skill');
      expect(existsSync(join(link, 'SKILL.md'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('installs for Antigravity when ~/.gemini/config/skills exists', () => {
    const { root, home, result } = install([], ['.claude', '.gemini/config/skills']);
    try {
      expect(result.exitCode).toBe(0);
      const link = join(home, '.gemini', 'config', 'skills', 'probe-skill');
      expect(existsSync(join(link, 'SKILL.md'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('installs for Antigravity when ~/.gemini/config/config.json exists', () => {
    const { root, home, result } = install([], ['.claude'], {
      '.gemini/config/config.json': '{}',
    });
    try {
      expect(result.exitCode).toBe(0);
      const link = join(home, '.gemini', 'config', 'skills', 'probe-skill');
      expect(existsSync(join(link, 'SKILL.md'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not detect Antigravity when only Gemini CLI ~/.gemini/skills exists', () => {
    const { root, home, result } = install([], ['.claude', '.gemini/skills']);
    try {
      expect(result.exitCode).toBe(0);
      expect(existsSync(join(home, '.agents', 'skills', 'probe-skill', 'SKILL.md'))).toBe(true);
      expect(existsSync(join(home, '.gemini', 'config', 'skills'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps a universal agent that reads ~/.agents/skills in the canonical directory', () => {
    const { root, home, result } = install(['github-copilot']);
    try {
      expect(result.exitCode).toBe(0);
      expect(existsSync(join(home, '.agents', 'skills', 'probe-skill', 'SKILL.md'))).toBe(true);
      expect(existsSync(join(home, '.copilot', 'skills', 'probe-skill'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

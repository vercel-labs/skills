import { describe, expect, it, vi } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ambientAgentEnvKeys,
  createCliTestEnvironment,
  createTestHomeEnvironment,
  runCli,
  runCliWithInput,
  stripLogo,
} from './test-utils.ts';

describe('CLI test environment', () => {
  it('redirects agent home overrides into the test home', () => {
    const home = join(tmpdir(), 'isolated-skills-home');
    expect(createTestHomeEnvironment(home)).toMatchObject({
      DSH_AGENTS_HOME: join(home, '.agents'),
      DSH_HOME: join(home, '.dsh'),
      GROK_HOME: join(home, '.grok'),
      SARVAM_HOME: join(home, '.sarvam'),
    });
  });

  it('does not inherit the parent agent environment in runCli', () => {
    vi.stubEnv('CODEX_SANDBOX', 'sandboxed');

    try {
      const result = runCli([]);

      expect(stripLogo(result.stdout)).toContain('The open agent skills ecosystem');
      expect(result.exitCode).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not inherit the parent agent environment in runCliWithInput', () => {
    vi.stubEnv('CODEX_SANDBOX', 'sandboxed');

    try {
      const result = runCliWithInput([], '');

      expect(stripLogo(result.stdout)).toContain('The open agent skills ecosystem');
      expect(result.exitCode).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('allows tests to opt in to agent mode explicitly', () => {
    const result = runCli([], undefined, { AI_AGENT: 'codex' });

    expect(result.stdout).toBe('');
    expect(result.exitCode).toBe(0);
  });

  it('drops ambient agent, proxy, XDG and CI variables from the child environment', () => {
    const ambient = {
      OPENCODE: '1',
      CLAUDECODE: '1',
      GROK_HOME: '/tmp/x',
      XDG_CONFIG_HOME: '/tmp/y',
      NODE_USE_ENV_PROXY: '1',
      CI: 'true',
    };
    for (const [key, value] of Object.entries(ambient)) vi.stubEnv(key, value);
    vi.stubEnv('PATH', '/test/bin');

    try {
      const env = createCliTestEnvironment();

      for (const key of Object.keys(ambient)) expect(env).not.toHaveProperty(key);
      expect(env.PATH).toBe('/test/bin');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps explicit overrides', () => {
    vi.stubEnv('XDG_CONFIG_HOME', '/tmp/ambient');

    try {
      const env = createCliTestEnvironment({
        HOME: '/tmp/home',
        XDG_CONFIG_HOME: '/tmp/override',
        INSTALL_INTERNAL_SKILLS: '1',
        CI: 'true',
      });

      expect(env).toMatchObject({
        HOME: '/tmp/home',
        XDG_CONFIG_HOME: '/tmp/override',
        INSTALL_INTERNAL_SKILLS: '1',
        CI: 'true',
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('lists ambient agent and CI variables for in-process tests', () => {
    expect(
      ambientAgentEnvKeys({ OPENCODE: '1', claudecode: '1', CI: 'true', PATH: '/bin', HOME: '/h' })
    ).toEqual(['OPENCODE', 'claudecode', 'CI']);
  });
});

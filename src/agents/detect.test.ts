import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ambientAgentEnvKeys } from '../utils/test-utils.ts';

describe('detectAgent', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllEnvs();
    for (const name of ambientAgentEnvKeys()) {
      vi.stubEnv(name, undefined);
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('does not treat Cursor integrated terminal (CURSOR_TRACE_ID only) as agent', async () => {
    vi.stubEnv('CURSOR_TRACE_ID', 'trace-123');
    vi.stubEnv('CURSOR_AGENT', '');
    vi.stubEnv('CURSOR_EXTENSION_HOST_ROLE', '');

    const { detectAgent } = await import('./detect.ts');
    const result = await detectAgent();

    expect(result.isAgent).toBe(false);
  });

  it('treats Cursor agent execution (CURSOR_AGENT) as agent', async () => {
    vi.stubEnv('CURSOR_TRACE_ID', 'trace-123');
    vi.stubEnv('CURSOR_AGENT', '1');

    const { detectAgent } = await import('./detect.ts');
    const result = await detectAgent();

    expect(result.isAgent).toBe(true);
    expect(result.agent?.name).toBe('cursor-cli');
  });

  it('treats Cursor agent execution (agent-exec role) as agent', async () => {
    vi.stubEnv('CURSOR_TRACE_ID', 'trace-123');
    vi.stubEnv('CURSOR_EXTENSION_HOST_ROLE', 'agent-exec');

    const { detectAgent } = await import('./detect.ts');
    const result = await detectAgent();

    expect(result.isAgent).toBe(true);
    expect(result.agent?.name).toBe('cursor-cli');
  });
});

describe('getAgentType', () => {
  it('maps a versioned Claude Code AI_AGENT value to claude-code', async () => {
    const { getAgentType } = await import('./detect.ts');

    expect(getAgentType('claude-code_2-1-326_agent')).toBe('claude-code');
    expect(getAgentType('claude-code')).toBe('claude-code');
    expect(getAgentType('claude')).toBe('claude-code');
  });

  it('returns null for an unknown agent, with or without a version', async () => {
    const { getAgentType } = await import('./detect.ts');

    expect(getAgentType('unknown-agent')).toBeNull();
    expect(getAgentType('unknown-agent_1-0-0_agent')).toBeNull();
  });
});

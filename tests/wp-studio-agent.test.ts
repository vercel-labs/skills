import { join } from 'path';
import { homedir } from 'os';
import { describe, expect, it } from 'vitest';
import { agents, isUniversalAgent, readsCanonicalGlobally } from '../src/agents/definitions.ts';
import { getAgentBaseDir } from '../src/agents/installer.ts';

describe('WordPress Studio agent support', () => {
  it('uses .agents/skills per project and ~/.studio/skills globally', () => {
    const config = agents['wp-studio'];
    expect(config.name).toBe('wp-studio');
    expect(config.displayName).toBe('WordPress Studio');
    expect(config.skillsDir).toBe('.agents/skills');
    expect(config.globalSkillsDir).toBe(join(homedir(), '.studio', 'skills'));
  });

  it('uses canonical .agents/skills per project but its own ~/.studio/skills globally', () => {
    expect(isUniversalAgent('wp-studio')).toBe(true);
    expect(readsCanonicalGlobally('wp-studio')).toBe(false);
    expect(getAgentBaseDir('wp-studio', false, '/tmp/site')).toBe(
      join('/tmp/site', '.agents', 'skills')
    );
    expect(getAgentBaseDir('wp-studio', true)).toBe(join(homedir(), '.studio', 'skills'));
  });
});

import { homedir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import {
  AGENT_PROJECT_SKILL_DIRS,
  agents,
  isUniversalAgent,
  readsCanonicalGlobally,
} from '../src/agents/definitions.ts';

describe('Zencoder agent support', () => {
  it('installs into the universal .agents/skills directory', () => {
    // https://docs.zencoder.ai/features/skills
    expect(agents.zencoder.skillsDir).toBe('.agents/skills');
    expect(agents.zencoder.globalSkillsDir).toBe(join(homedir(), '.agents/skills'));
    expect(isUniversalAgent('zencoder')).toBe(true);
    expect(readsCanonicalGlobally('zencoder')).toBe(true);
  });

  it('keeps legacy .zencoder/skills in project discovery paths', () => {
    expect(AGENT_PROJECT_SKILL_DIRS).toContain('.zencoder/skills');
  });
});

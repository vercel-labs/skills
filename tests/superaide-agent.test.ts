import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { agents, getSuperAideHome, isSuperAideInstalled } from '../src/agents/definitions.ts';

describe('SuperAide agent support', () => {
  it('uses .superaide/skills for project and global skills', () => {
    expect(agents.superaide.name).toBe('superaide');
    expect(agents.superaide.displayName).toBe('SuperAide');
    expect(agents.superaide.skillsDir).toBe('.superaide/skills');
    expect(agents.superaide.globalSkillsDir).toBe(join(getSuperAideHome(), 'skills'));
    expect(join(getSuperAideHome('/tmp/home', {}), 'skills')).toBe(
      join('/tmp/home', '.superaide', 'skills')
    );
  });

  it('resolves the data home from SUPERAIDE_HOME, then DEEPWORK_HOME, then ~/.superaide', () => {
    expect(getSuperAideHome('/tmp/home', { SUPERAIDE_HOME: '/custom/sa' })).toBe('/custom/sa');
    expect(getSuperAideHome('/tmp/home', { DEEPWORK_HOME: '/custom/dw' })).toBe('/custom/dw');
    expect(
      getSuperAideHome('/tmp/home', { SUPERAIDE_HOME: '  ', DEEPWORK_HOME: '/custom/dw' })
    ).toBe('/custom/dw');
    expect(getSuperAideHome('/tmp/home', {})).toBe(join('/tmp/home', '.superaide'));
  });

  it('detects SuperAide from its data home', () => {
    const home = '/tmp/home';
    const exists = (path: string) => path === join(home, '.superaide');

    expect(isSuperAideInstalled(home, exists, {})).toBe(true);
    expect(isSuperAideInstalled(home, () => false, {})).toBe(false);
  });

  it('honours an overridden data home when detecting', () => {
    const exists = (path: string) => path === '/custom/sa';

    expect(isSuperAideInstalled('/tmp/home', exists, { SUPERAIDE_HOME: '/custom/sa' })).toBe(true);
  });
});

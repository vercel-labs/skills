import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../src/utils/test-utils.ts';

describe('San installation', () => {
  it.each([
    { name: 'project', flags: ['--agent', 'san'], target: ['.san', 'skills'] },
    { name: 'global', flags: ['--agent', 'san', '-g'], target: ['home', '.san', 'skills'] },
    { name: 'auto-detected global', flags: ['-g'], target: ['home', '.san', 'skills'] },
  ])('installs to the $name directory', ({ flags, target }) => {
    const project = mkdtempSync(join(tmpdir(), 'skills-san-'));
    try {
      const home = join(project, 'home');
      mkdirSync(join(home, '.san'), { recursive: true });
      const source = join(project, 'source');
      mkdirSync(source);
      writeFileSync(join(source, 'SKILL.md'), '---\nname: probe\ndescription: Probe\n---\nBody\n');

      const result = runCli(['add', source, '-y', ...flags], project, { HOME: home });
      expect(result.exitCode).toBe(0);
      expect(existsSync(join(project, ...target, 'probe', 'SKILL.md'))).toBe(true);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

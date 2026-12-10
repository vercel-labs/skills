import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/utils/test-utils.ts';

describe('add summary: overwrites', () => {
  let root: string;
  let home: string;
  let project: string;
  let source: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'skills-overwrite-check-'));
    home = join(root, 'home');
    project = join(root, 'project');
    source = join(root, 'source');
    mkdirSync(home, { recursive: true });
    mkdirSync(project, { recursive: true });
    mkdirSync(join(source, 'demo'), { recursive: true });
    writeFileSync(
      join(source, 'demo', 'SKILL.md'),
      '---\nname: demo\ndescription: Demo skill\n---\n\n# Demo\n'
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const add = (...args: string[]) =>
    runCli(['add', source, '-y', ...args], project, { HOME: home });

  it('still warns for an agent with its own global skills dir', () => {
    add('-g', '--agent', 'claude-code');

    const second = add('-g', '--agent', 'claude-code');

    expect(second.stdout).toMatch(/overwrites:\s+Claude Code/);
  });
});

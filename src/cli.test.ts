import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createTestHomeEnvironment, runCli } from './utils/test-utils.ts';

describe('skills CLI', () => {
  describe('subcommand --help', () => {
    // Each subcommand invoked with --help/-h must short-circuit to help output
    // before the subcommand handler runs, so no side effects (telemetry,
    // network calls, lock-file writes) can happen.
    const cases: Array<[string, string]> = [
      ['experimental_install --help routes to top-level help', 'experimental_install'],
    ];

    for (const [label, command] of cases) {
      it(label, () => {
        const result = runCli([command, '--help']);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('Usage: skills <command> [options]');
      });
    }
  });

  describe('unknown options', () => {
    const commandCases: Array<[string, string[]]> = [
      ['config', ['config', '--not-a-real-flag']],
      ['find', ['find', 'react', '--not-a-real-flag']],
    ];

    for (const [label, args] of commandCases) {
      it(`${label} rejects unknown options with exit code 1`, () => {
        const expectedFlag = args[args.length - 1]!;
        const result = runCli(args);
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain(`Unknown option: ${expectedFlag}`);
      });
    }
  });
});

describe('interactive find installs', () => {
  const skill = '---\nname: demo\ndescription: Demo skill\n---\nHello demo\n';

  function selectDemo(config: string, ...flags: string[]) {
    const root = mkdtempSync(join(tmpdir(), 'skills-find-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const project = join(root, 'project');
    const home = join(root, 'home');
    const env = createTestHomeEnvironment(home);
    const state = join(env.XDG_STATE_HOME!, 'skills');
    for (const dir of [
      state,
      join(home, '.claude'),
      join(project, '.claude'),
      join(root, 'demo'),
    ]) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(
      join(state, '.skill-lock.json'),
      JSON.stringify({
        version: 3,
        skills: {},
        dismissed: { findSkillsPrompt: true },
      })
    );
    writeFileSync(join(root, 'demo/SKILL.md'), skill);
    writeFileSync(join(project, 'skills.config.yaml'), config);

    // Drive the actual CLI prompt through a TTY stream. Select after the search
    // response has rendered, then accept defaults for subsequent install prompts.
    writeFileSync(
      join(root, 'terminal.mjs'),
      `
      import { PassThrough } from 'node:stream';
      import { resolve } from 'node:path';
      const input = new PassThrough();
      Object.defineProperty(process, 'stdin', { value: input });
      input.isTTY = true;
      let search = true;
      input.setRawMode = enabled => {
        if (!enabled) return;
        const keys = search ? 'de' : '\\r';
        search = false;
        setImmediate(() => input.write(keys));
      };
      globalThis.fetch = async url => {
        if (new URL(url).searchParams.get('q') !== 'de') throw Error('Unexpected request');
        setImmediate(() => input.write('\\r'));
        return Response.json({ skills: [
          { id: 'owner/repo/demo', name: 'demo', source: resolve('../demo'), installs: 1 },
        ] });
      };
    `
    );
    const result = runCli(['find', ...flags], project, {
      ...env,
      NODE_OPTIONS: '--import=../terminal.mjs',
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain('Installing demo from');
    return {
      stdout: result.stdout,
      shared: join(project, '.agents/skills/demo'),
      claude: join(project, '.claude/skills/demo'),
      lock: join(project, 'skills-lock.json'),
      ignore: join(project, '.gitignore'),
    };
  }

  it('excludes the selected skill before writing files', () => {
    const { stdout, shared, claude, lock } = selectDemo('exclude: [demo]');
    expect(stdout).toContain('All requested skills were excluded');
    for (const path of [shared, claude, lock]) {
      expect(lstatSync(path, { throwIfNoEntry: false })).toBeUndefined();
    }
  });

  it('ignores project exclusions with --no-config', () => {
    const { shared, lock } = selectDemo('exclude: [demo]', '--no-config');
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(join(shared, 'SKILL.md'), 'utf8')).toBe(skill);
    expect(JSON.parse(readFileSync(lock, 'utf8')).skills.demo).toBeDefined();
  });

  it('copies into the agent directory when configured', () => {
    const { claude } = selectDemo('mode: copy');
    expect(lstatSync(claude).isDirectory()).toBe(true);
    expect(readFileSync(join(claude, 'SKILL.md'), 'utf8')).toBe(skill);
  });

  it('ignores both installed paths when configured', () => {
    const { ignore } = selectDemo('gitignore: always');
    expect(existsSync(ignore)).toBe(true);
    expect(readFileSync(ignore, 'utf8').split(/\r?\n/)).toEqual(
      expect.arrayContaining(['/.agents/skills/demo', '/.claude/skills/demo'])
    );
  });

  it('installs without a project lock when disabled', () => {
    const { shared, lock } = selectDemo('lockfile: false');
    expect(readFileSync(join(shared, 'SKILL.md'), 'utf8')).toBe(skill);
    expect(lstatSync(lock, { throwIfNoEntry: false })).toBeUndefined();
  });

  it('leaves excluded agents untouched', () => {
    const { shared, claude } = selectDemo('agents: {exclude: [claude-code]}');
    expect(readFileSync(join(shared, 'SKILL.md'), 'utf8')).toBe(skill);
    expect(lstatSync(claude, { throwIfNoEntry: false })).toBeUndefined();
  });
});

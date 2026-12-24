import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createTestHomeEnvironment, hasLogo, runCli } from './utils/test-utils.ts';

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

describe('find logo', () => {
  it('shows the logo only above the interactive picker', () => {
    const preload = (source: string) => ({
      NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(source)}`,
    });
    const terminal = `
      import { PassThrough } from 'node:stream';
      const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
      Object.defineProperty(process, 'stdin', { value: stdin });
      globalThis.fetch = async () => Response.json({ skills: [
        { id: 'owner/repo/demo', name: 'demo', source: 'owner/repo', installs: 1 },
      ] });
    `;

    const query = runCli(['find', 'demo'], undefined, preload(terminal));
    expect(query.exitCode, query.stderr).toBe(0);
    expect(query.stdout).toMatch(/^Install with npx skills add/);

    const piped = runCli(['find']);
    expect(piped.exitCode, piped.stderr).toBe(0);
    expect(piped.stdout).toMatch(/^Tip: if running in a coding agent/);

    const picker = runCli(['find'], undefined, preload(`${terminal}stdin.write('\\x03');`));
    expect(picker.exitCode, picker.stderr).toBe(0);
    expect(hasLogo(picker.stdout)).toBe(true);
    expect(picker.stdout).toContain('Search cancelled');
  });
});

describe('interactive find installs', () => {
  it('passes resolved config to interactive installs and honors --no-config', () => {
    const skill = '---\nname: demo\ndescription: Demo skill\n---\nHello demo\n';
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
    writeFileSync(join(project, 'skills.config.yaml'), 'exclude: [demo]\n');

    // Drive the interactive prompt through a TTY stream and accept install defaults.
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

    const runFindCli = (...flags: string[]) => {
      const result = runCli(['find', ...flags], project, {
        ...env,
        NODE_OPTIONS: '--import=../terminal.mjs',
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain('Installing demo from');
      return result;
    };

    const shared = join(project, '.agents/skills/demo');
    const claude = join(project, '.claude/skills/demo');
    const lock = join(project, 'skills-lock.json');

    const excluded = runFindCli();
    expect(excluded.stdout).toContain('All requested skills were excluded');
    for (const path of [shared, claude, lock]) {
      expect(lstatSync(path, { throwIfNoEntry: false })).toBeUndefined();
    }

    runFindCli('--no-config');
    expect(readFileSync(join(shared, 'SKILL.md'), 'utf8')).toBe(skill);
    expect(JSON.parse(readFileSync(lock, 'utf8')).skills.demo).toBeDefined();

    // Project config `gitignore: always` must not write through a symlinked .gitignore.
    const external = join(root, 'external-gitconfig');
    const externalContent = '[user]\n\tname = keep\n';
    writeFileSync(external, externalContent);
    writeFileSync(join(project, 'skills.config.yaml'), 'gitignore: always\n');
    symlinkSync(external, join(project, '.gitignore'));

    const withGitignore = runFindCli();
    expect(readFileSync(external, 'utf8')).toBe(externalContent);
    expect(lstatSync(join(project, '.gitignore')).isSymbolicLink()).toBe(true);
    expect(withGitignore.stdout).toContain('Skipped updating');
  });
});

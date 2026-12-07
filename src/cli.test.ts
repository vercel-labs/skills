import { describe, it, expect } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { runCli, runCliOutput, stripLogo, hasLogo } from './utils/test-utils.ts';

describe('skills CLI', () => {
  describe('--help', () => {
    it('should display help message', () => {
      const output = runCliOutput(['--help']);
      expect(output).toContain('Usage: skills <command> [options]');
      expect(output).toContain('Manage Skills:');
      expect(output).toContain('init [name]');
      expect(output).toContain('add <package>');
      expect(output).toContain('use <package>@<skill>');
      expect(output).toContain('update');
      expect(output).toContain('Add Options:');
      expect(output).toContain('Use Options:');
      expect(output).toContain('-g, --global');
      expect(output).toContain('-a, --agent');
      expect(output).toContain('-s, --skill');
      expect(output).toContain('-l, --list');
      expect(output).toContain('-y, --yes');
      expect(output).toContain('--all');
      expect(output).not.toContain('OpenClaw community skills');
    });

    it('should show same output for -h alias', () => {
      const helpOutput = runCliOutput(['--help']);
      const hOutput = runCliOutput(['-h']);
      expect(hOutput).toBe(helpOutput);
    });
  });

  describe('--version', () => {
    it('should display version number', () => {
      const output = runCliOutput(['--version']);
      expect(output.trim()).toMatch(/^\d+\.\d+\.\d+$/);
    });

    it('should match package.json version', () => {
      const output = runCliOutput(['--version']);
      const pkg = JSON.parse(
        readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf-8')
      );
      expect(output.trim()).toBe(pkg.version);
    });
  });

  describe('no arguments', () => {
    it('should display banner', () => {
      const result = runCli([]);
      const output = stripLogo(result.stdout);
      expect(output).toContain('The open agent skills ecosystem');
      expect(output).toContain('npx skills add');
      expect(output).toContain('npx skills use');
      expect(output).toContain('npx skills update');
      expect(output).toContain('npx skills init');
      expect(output).toContain('skills.sh');
    });
  });

  describe('unknown command', () => {
    it('should show error for unknown command', () => {
      const output = runCliOutput(['unknown-command']);
      expect(output).toMatchInlineSnapshot(`
        "[SKILLS_UNKNOWN_COMMAND] Unknown command: unknown-command
        ╰▶ fix: Run skills --help for usage.
        "
      `);
    });

    it('should exit with code 1 for unknown command', () => {
      const result = runCli(['unknown-command']);
      expect(result.exitCode).toBe(1);
    });

    it('should exit with code 0 for top-level --help', () => {
      const result = runCli(['--help']);
      expect(result.exitCode).toBe(0);
    });

    it('should exit with code 0 for --version', () => {
      const result = runCli(['--version']);
      expect(result.exitCode).toBe(0);
    });
  });

  describe('subcommand --help', () => {
    // Each subcommand invoked with --help/-h must short-circuit to help output
    // before the subcommand handler runs, so no side effects (telemetry,
    // network calls, lock-file writes) can happen.
    const cases: Array<[string, string]> = [
      ['add --help routes to top-level help', 'add'],
      ['update --help routes to top-level help', 'update'],
      ['check --help routes to top-level help', 'check'],
      ['list --help routes to top-level help', 'list'],
      ['init --help routes to top-level help', 'init'],
      ['find --help routes to top-level help', 'find'],
      ['install --help routes to top-level help', 'install'],
      ['experimental_install --help routes to top-level help', 'experimental_install'],
      ['sync --help routes to top-level help', 'sync'],
      ['experimental_sync --help routes to top-level help', 'experimental_sync'],
    ];

    for (const [label, command] of cases) {
      it(label, () => {
        const result = runCli([command, '--help']);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('Usage: skills <command> [options]');
      });

      it(`${label} (-h alias)`, () => {
        const result = runCli([command, '-h']);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('Usage: skills <command> [options]');
      });
    }

    it('remove --help routes to remove-specific help', () => {
      const result = runCli(['remove', '--help']);
      expect(result.exitCode).toBe(0);
      // remove has its own help screen distinct from the top-level usage banner
      expect(result.stdout).toContain('skills remove');
    });

    it('update --help does not run the update flow', () => {
      const result = runCli(['update', '--help']);
      expect(result.exitCode).toBe(0);
      // The update flow prints this banner; it must not appear when --help is
      // passed, otherwise the side-effecting check is being executed.
      expect(result.stdout).not.toContain('Checking for skill updates');
      expect(result.stderr).not.toContain('Checking for skill updates');
    });
  });

  describe('unknown options', () => {
    const commandCases: Array<[string, string[]]> = [
      ['add', ['add', 'owner/repo', '--not-a-real-flag']],
      ['add alias a', ['a', 'owner/repo', '--not-a-real-flag']],
      ['install restore', ['install', '--not-a-real-flag']],
      ['install alias i restore', ['i', '--not-a-real-flag']],
      ['install with source', ['install', 'owner/repo', '--not-a-real-flag']],
      ['install with restore-only flag and source', ['install', 'owner/repo', '--force']],
      ['experimental_install', ['experimental_install', '--not-a-real-flag']],
      ['config', ['config', '--not-a-real-flag']],
      ['find', ['find', 'react', '--not-a-real-flag']],
      ['init', ['init', '--not-a-real-flag']],
      ['list', ['list', '--not-a-real-flag']],
      ['list alias ls', ['ls', '--not-a-real-flag']],
      ['remove', ['remove', 'my-skill', '--not-a-real-flag']],
      ['remove alias rm', ['rm', 'my-skill', '--not-a-real-flag']],
      ['sync', ['sync', '--not-a-real-flag']],
      ['experimental_sync', ['experimental_sync', '--not-a-real-flag']],
      ['update', ['update', '--not-a-real-flag']],
      ['check', ['check', '--not-a-real-flag']],
      ['use', ['use', 'owner/repo@skill', '--not-a-real-flag']],
    ];

    for (const [label, args] of commandCases) {
      it(`${label} rejects unknown options with exit code 1`, () => {
        const expectedFlag = args[args.length - 1]!;
        const result = runCli(args);
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain(`Unknown option: ${expectedFlag}`);
      });
    }

    it('init rejects unknown options without creating files', () => {
      const dir = join(tmpdir(), `skills-cli-init-unknown-${Date.now()}`);
      mkdirSync(dir, { recursive: true });
      try {
        const result = runCli(['init', '--dry-run'], dir);
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain('Unknown option: --dry-run');
        expect(existsSync(join(dir, 'SKILL.md'))).toBe(false);
        expect(existsSync(join(dir, '--dry-run'))).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('add --json rejects unknown options while keeping stdout valid JSON', () => {
      const result = runCli(['add', 'owner/repo', '--json', '--dry-run']);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('Unknown option: --dry-run');
      expect(JSON.parse(result.stdout.trim())).toEqual([]);
    });
  });

  describe('logo display', () => {
    it('should not display logo for list command', () => {
      const output = runCliOutput(['list']);
      expect(hasLogo(output)).toBe(false);
    });

    it('should not display logo for check command', () => {
      // Note: check command makes GitHub API calls, so we just verify initial output
      const output = runCliOutput(['check']);
      expect(hasLogo(output)).toBe(false);
    }, 60000);

    it('should not display logo for update command', () => {
      // Note: update command makes GitHub API calls, so we just verify initial output
      const output = runCliOutput(['update']);
      expect(hasLogo(output)).toBe(false);
    }, 60000);
  });
});

import { describe, expect, it } from 'vitest';
import { runCli } from './utils/test-utils.ts';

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

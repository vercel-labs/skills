import { describe, expect, it } from 'vitest';
import { parseCliArgs } from './args.ts';
import { parseInitOptions } from './init.ts';
import { parseInstallOptions } from './install.ts';

const spec = {
  global: { type: 'boolean', short: 'g' },
  yes: { type: 'boolean', short: 'y' },
  agent: { type: 'list', short: 'a', value: 'an agent name' },
  metadata: { type: 'string', value: 'a JSON value' },
  source: { type: 'string', short: 's', value: 'a source', single: true },
} as const;

const parse = (args: string[], options?: Parameters<typeof parseCliArgs>[2]) => {
  const { errors, ...rest } = parseCliArgs(args, spec, options);
  return { ...rest, errors: errors.map((e) => e.message) };
};

describe('parseCliArgs', () => {
  it('rejects values on boolean options', () => {
    expect(parse(['--global=true', 'src'])).toMatchObject({
      values: {},
      positionals: ['src'],
      errors: ['--global does not take a value'],
    });
  });

  it('rejects prototype keys that are not in the spec', () => {
    expect(parse(['--__proto__', 'x'])).toMatchObject({
      unknown: ['--__proto__'],
      errors: ['Unknown option: --__proto__'],
    });
    expect(parse(['--toString=1'])).toMatchObject({
      unknown: ['--toString'],
      errors: ['Unknown option: --toString'],
    });
  });

  it('enforces single-value string options and narrows the parsed value', () => {
    expect(parse(['--source', 'one'])).toMatchObject({
      values: { source: 'one' },
      errors: [],
    });
    expect(parse(['-s', 'one', '--source', 'two', '--source', 'three'])).toMatchObject({
      values: { source: 'one' },
      errors: ['Only one --source value can be provided'],
    });
  });
});

describe('command option parsers reject unknown options', () => {
  it('parses valid install and init options', () => {
    expect(
      parseInstallOptions([
        '-a',
        'claude-code',
        '--copy',
        '--dry-run',
        '--frozen-lockfile',
        '--force',
      ])
    ).toEqual({
      options: {
        agent: ['claude-code'],
        copy: true,
        dryRun: true,
        frozenLockfile: true,
        force: true,
      },
    });
    expect(parseInstallOptions(['--no-frozen-lockfile'])).toEqual({
      options: { frozenLockfile: false },
    });
    expect(parseInitOptions([])).toEqual({ name: undefined });
    expect(parseInitOptions(['my-skill'])).toEqual({ name: 'my-skill' });
    expect(parseInitOptions(['--', '-my-skill'])).toEqual({ name: '-my-skill' });
  });
});

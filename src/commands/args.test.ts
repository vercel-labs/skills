import { describe, it, expect } from 'vitest';
import { parseCliArgs, verifyCliArgs } from './args.ts';
import { parseAddOptions } from './add/add.ts';
import { parseFindOptions } from './find.ts';
import { parseInitOptions } from './init.ts';
import { parseInstallOptions } from './install.ts';
import { parseListOptions } from './list.ts';
import { parseRemoveOptions } from './remove.ts';
import { parseSyncOptions } from './sync.ts';
import { parseUpdateOptions } from './update/update.ts';
import { parseUseOptions } from './use.ts';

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
  it('reads space and equals forms the same for one value', () => {
    expect(parse(['--agent', 'cursor']).values).toEqual({ agent: ['cursor'] });
    expect(parse(['--agent=cursor']).values).toEqual({ agent: ['cursor'] });
    expect(parse(['-a', 'cursor']).values).toEqual({ agent: ['cursor'] });
    expect(parse(['-a=cursor']).values).toEqual({ agent: ['cursor'] });
    expect(parse(['-acursor']).values).toEqual({ agent: ['cursor'] });
  });

  it('collects following arguments for list options only in the space form', () => {
    expect(parse(['--agent', 'a', 'b', '-g', 'src'])).toMatchObject({
      values: { agent: ['a', 'b'], global: true },
      positionals: ['src'],
    });
    expect(parse(['--agent=a', 'src'])).toMatchObject({
      values: { agent: ['a'] },
      positionals: ['src'],
    });
    expect(parse(['--agent=a', '--agent', 'b', 'c']).values).toEqual({ agent: ['a', 'b', 'c'] });
  });

  it('keeps values containing = and leading dashes in the equals form', () => {
    expect(parse(['--metadata={"a":"b=c"}']).values).toEqual({ metadata: ['{"a":"b=c"}'] });
    expect(parse(['--agent=-x']).values).toEqual({ agent: ['-x'] });
  });

  it('expands grouped short switches', () => {
    expect(parse(['-gy']).values).toEqual({ global: true, yes: true });
  });

  it('treats everything after -- as positional', () => {
    expect(parse(['--agent', 'a', '--', 'b', '--global'])).toMatchObject({
      values: { agent: ['a'] },
      positionals: ['b', '--global'],
    });
  });

  it('reports missing values instead of taking the next option', () => {
    expect(parse(['--agent', '-y'])).toMatchObject({
      values: {},
      errors: ['--agent requires an agent name'],
    });
    expect(parse(['--agent=']).errors).toEqual(['--agent requires an agent name']);
    expect(parse(['-a']).errors).toEqual(['-a requires an agent name']);
    expect(parse(['--metadata']).errors).toEqual(['--metadata requires a JSON value']);
  });

  it('rejects values on boolean options', () => {
    expect(parse(['--global=true', 'src'])).toMatchObject({
      values: {},
      positionals: ['src'],
      errors: ['--global does not take a value'],
    });
  });

  it('rejects unknown options by default', () => {
    expect(parse(['--force', 'src', '--frozen-lockfile=1', '-gz'])).toMatchObject({
      values: { global: true },
      positionals: ['src'],
      unknown: ['--force', '--frozen-lockfile', '-z'],
      errors: [
        'Unknown option: --force',
        'Unknown option: --frozen-lockfile',
        'Unknown option: -z',
      ],
    });
  });

  it('can allow unknown options when opted in', () => {
    expect(parse(['--force', 'src', '--frozen-lockfile=1'], { allowUnknown: true })).toMatchObject({
      positionals: ['src'],
      unknown: ['--force', '--frozen-lockfile'],
      errors: [],
    });
  });

  it('accepts global --color and --no-color flags without values', () => {
    expect(parse(['--color', '--no-color', 'src'])).toMatchObject({
      values: {},
      positionals: ['src'],
      unknown: [],
      errors: [],
    });
    expect(parse(['--color=always'])).toMatchObject({
      errors: ['--color does not take a value'],
    });
    expect(parse(['--no-color=1'])).toMatchObject({
      errors: ['--no-color does not take a value'],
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

describe('verifyCliArgs', () => {
  it('returns parsed values and positionals when all options are valid', () => {
    expect(verifyCliArgs(['-g', '--source', 'repo', 'skill-a'], spec)).toEqual({
      values: { global: true, source: 'repo' },
      positionals: ['skill-a'],
    });
  });

  it('throws the first diagnostic for unknown, malformed, or duplicate options', () => {
    expect(() => verifyCliArgs(['--wat'], spec)).toThrow('Unknown option: --wat');
    expect(() => verifyCliArgs(['--global=true'], spec)).toThrow('--global does not take a value');
    expect(() => verifyCliArgs(['--agent'], spec)).toThrow('--agent requires an agent name');
    expect(() => verifyCliArgs(['--source', 'a', '--source', 'b'], spec)).toThrow(
      'Only one --source value can be provided'
    );
  });
});

describe('command option parsers reject unknown options', () => {
  it('rejects unknown options in error-returning parsers', () => {
    expect(parseAddOptions(['owner/repo', '--dry-run', '-z']).errors.map((e) => e.message)).toEqual(
      ['Unknown option: --dry-run', 'Unknown option: -z']
    );
    expect(parseFindOptions(['react', '--global']).errors.map((e) => e.message)).toEqual([
      'Unknown option: --global',
    ]);
    expect(parseUseOptions(['owner/repo', '--wat']).errors.map((e) => e.message)).toEqual([
      'Unknown option: --wat',
    ]);
  });

  it('rejects unknown options in throwing parsers', () => {
    expect(() => parseInitOptions(['--global'])).toThrow('Unknown option: --global');
    expect(() => parseInstallOptions(['--global'])).toThrow('Unknown option: --global');
    expect(() => parseListOptions(['--all'])).toThrow('Unknown option: --all');
    expect(() => parseRemoveOptions(['--dry-run'])).toThrow('Unknown option: --dry-run');
    expect(() => parseSyncOptions(['--force'])).toThrow('Unknown option: --force');
    expect(() => parseUpdateOptions(['--dry-run'])).toThrow('Unknown option: --dry-run');
  });

  it('parses valid install and init options', () => {
    expect(
      parseInstallOptions(['-a', 'claude-code', '--dry-run', '--frozen-lockfile', '--force'])
    ).toEqual({
      options: {
        agent: ['claude-code'],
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

describe('parseAddOptions with equals syntax', () => {
  it('filters with --skill=<name> (#2039)', () => {
    const { source, options, errors } = parseAddOptions(['owner/repo', '--skill=foo']);
    expect(errors).toEqual([]);
    expect(source).toEqual(['owner/repo']);
    expect(options.skill).toEqual(['foo']);
  });

  it('does not take the source as an agent after --agent=<name>', () => {
    const { source, options } = parseAddOptions(['--agent=claude-code', 'owner/repo']);
    expect(source).toEqual(['owner/repo']);
    expect(options.agent).toEqual(['claude-code']);
  });
});

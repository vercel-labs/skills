import { parseArgs } from 'node:util';
import type { Diagnostic } from 'nostics';
import { diagnostics } from '../diagnostics.ts';

/**
 * - `boolean`: a switch; `--flag=value` is an error.
 * - `string`: one value per occurrence (`--flag value` or `--flag=value`).
 *   Set `single: true` to reject repeating the option and narrow its value to `string`.
 * - `list`: like `string`, but the space form also takes the arguments that
 *   follow, up to the next option (`--agent a b`). The `=` form takes exactly
 *   one value, so `--agent=a source` keeps `source` positional.
 */
export type OptionSpec =
  | { type: 'boolean'; short?: string }
  | {
      type: 'string';
      short?: string;
      /** e.g. 'an agent name' */
      value?: string;
      /** Reject passing the option more than once. */
      single?: boolean;
    }
  | { type: 'list'; short?: string; /** e.g. 'an agent name' */ value?: string };

type SpecMap = Record<string, OptionSpec>;

type OptionValues<S extends SpecMap> = {
  [K in keyof S]?: S[K] extends { type: 'boolean' }
    ? true
    : S[K] extends { type: 'string'; single: true }
      ? string
      : string[];
};

export interface ParsedCliArgs<S extends SpecMap> {
  values: OptionValues<S>;
  positionals: string[];
  /** Options not in the spec, as typed (`--foo`). */
  unknown: string[];
  errors: Diagnostic[];
}

export interface ParseCliArgsOptions {
  /** Keep unknown options in `unknown` without recording `SKILLS_UNKNOWN_OPTION` errors. */
  allowUnknown?: boolean;
}

/** Global flags honored across all commands (e.g. `src/ui/color.ts`). */
const GLOBAL_OPTIONS: SpecMap = {
  color: { type: 'boolean' },
  'no-color': { type: 'boolean' },
};

/**
 * Parse and verify subcommand arguments with `util.parseArgs`, which handles
 * `--flag=value`, short aliases, grouped short switches (`-gy`) and the `--`
 * terminator.
 *
 * Runs `parseArgs` in non-strict mode and validates every token here so one
 * call reports unknown options, unexpected values on booleans, missing option
 * values, and repeated `single` options.
 */
export function parseCliArgs<const S extends SpecMap>(
  args: string[],
  spec: S,
  parseOptions: ParseCliArgsOptions = {}
): ParsedCliArgs<S> {
  const options: Record<string, { type: 'boolean' | 'string'; short?: string }> = {
    color: { type: 'boolean' },
    'no-color': { type: 'boolean' },
  };
  for (const [name, { type, short }] of Object.entries(spec)) {
    options[name] = { type: type === 'boolean' ? 'boolean' : 'string', ...(short && { short }) };
  }

  const { tokens } = parseArgs({
    args,
    options,
    strict: false,
    allowPositionals: true,
    tokens: true,
  });

  const values: Record<string, true | string | string[]> = {};
  const positionals: string[] = [];
  const unknown: string[] = [];
  const errors: Diagnostic[] = [];
  const duplicateReported = new Set<string>();

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind === 'option-terminator') continue;
    if (token.kind === 'positional') {
      if (token.value) positionals.push(token.value);
      continue;
    }

    const isCommandOption = Object.hasOwn(spec, token.name);
    const optionDef = isCommandOption
      ? spec[token.name]
      : Object.hasOwn(GLOBAL_OPTIONS, token.name)
        ? GLOBAL_OPTIONS[token.name]
        : undefined;

    if (!optionDef) {
      unknown.push(token.rawName);
      if (!parseOptions.allowUnknown) {
        errors.push(diagnostics.SKILLS_UNKNOWN_OPTION({ option: token.rawName }));
      }
      continue;
    }

    if (optionDef.type === 'boolean') {
      if (token.value !== undefined) {
        errors.push(diagnostics.SKILLS_OPTION_TAKES_NO_VALUE({ option: token.rawName }));
      } else if (isCommandOption) {
        values[token.name] = true;
      }
      continue;
    }

    // parseArgs reads `-s=foo` as `-s` with value `=foo`, like getopt.
    let value = token.value;
    if (token.inlineValue && !token.rawName.startsWith('--') && value?.startsWith('=')) {
      value = value.slice(1);
    }

    // In non-strict mode parseArgs takes the next argument as the value even
    // when it is another option (`--agent -y`).
    if (!value || (!token.inlineValue && value.startsWith('-'))) {
      errors.push(
        diagnostics.SKILLS_OPTION_REQUIRES_VALUE({
          option: token.rawName,
          value: optionDef.value ?? 'a value',
        })
      );
      continue;
    }

    if (optionDef.type === 'string' && optionDef.single) {
      if (values[token.name] !== undefined) {
        if (!duplicateReported.has(token.name)) {
          duplicateReported.add(token.name);
          errors.push(diagnostics.SKILLS_DUPLICATE_OPTION({ option: `--${token.name}` }));
        }
      } else {
        values[token.name] = value;
      }
      continue;
    }

    const list = (values[token.name] ??= []) as string[];
    list.push(value);
    if (optionDef.type === 'list' && !token.inlineValue) {
      while (tokens[i + 1]?.kind === 'positional') {
        const next = tokens[++i]!;
        if (next.kind === 'positional' && next.value) list.push(next.value);
      }
    }
  }

  return { values: values as OptionValues<S>, positionals, unknown, errors };
}

/** For commands without an error channel: `main()` reports thrown option diagnostics. */
export function throwFirstError(errors: Diagnostic[]): void {
  if (errors[0]) throw errors[0];
}

/** Parse and verify subcommand arguments, throwing the first diagnostic if any option is invalid. */
export function verifyCliArgs<const S extends SpecMap>(
  args: string[],
  spec: S
): Pick<ParsedCliArgs<S>, 'values' | 'positionals'> {
  const { values, positionals, errors } = parseCliArgs(args, spec);
  throwFirstError(errors);
  return { values, positionals };
}

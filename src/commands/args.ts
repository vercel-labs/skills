import { parseArgs } from 'node:util';
import type { Diagnostic } from 'nostics';
import { diagnostics as D } from '../diagnostics.ts';

export type OptionSpec =
  | { type: 'boolean'; short?: string }
  | { type: 'string'; short?: string; value?: string; single?: boolean }
  | { type: 'list'; short?: string; value?: string };
type Spec = Record<string, OptionSpec>;
type OptionValues<S extends Spec> = {
  [K in keyof S]?: S[K] extends { type: 'boolean' }
    ? true
    : S[K] extends { type: 'string'; single: true }
      ? string
      : string[];
};
export type ParsedCliArgs<S extends Spec> = {
  values: OptionValues<S>;
  positionals: string[];
  unknown: string[];
  errors: Diagnostic[];
};
export type ParseCliArgsOptions = { allowUnknown?: boolean };
const B = { type: 'boolean' } as const;
const GLOBAL: Spec = { color: B, 'no-color': B };
export function parseCliArgs<const S extends Spec>(
  args: string[],
  spec: S,
  o: ParseCliArgsOptions = {}
): ParsedCliArgs<S> {
  const options: Record<string, { type: 'boolean' | 'string'; short?: string }> = {
    color: B,
    'no-color': B,
  };
  for (const [k, { type, short }] of Object.entries(spec))
    options[k] = { type: type === 'boolean' ? 'boolean' : 'string', ...(short && { short }) };
  const { tokens } = parseArgs({
    args,
    options,
    strict: false,
    allowPositionals: true,
    tokens: true,
  });
  const values: Record<string, true | string | string[]> = {};
  const [positionals, unknown]: [string[], string[]] = [[], []];
  const errors: Diagnostic[] = [];
  const dups = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind === 'option-terminator') continue;
    if (t.kind === 'positional') {
      if (t.value) positionals.push(t.value);
      continue;
    }
    const { name, rawName: raw, value: tv, inlineValue: inl } = t;
    const isCmd = Object.hasOwn(spec, name);
    const d = isCmd ? spec[name] : Object.hasOwn(GLOBAL, name) ? GLOBAL[name] : undefined;
    if (!d) {
      unknown.push(raw);
      if (!o.allowUnknown) errors.push(D.SKILLS_UNKNOWN_OPTION({ option: raw }));
    } else if (d.type === 'boolean') {
      if (tv !== undefined) errors.push(D.SKILLS_OPTION_TAKES_NO_VALUE({ option: raw }));
      else if (isCmd) values[name] = true;
    } else {
      const val = inl && !raw.startsWith('--') && tv?.startsWith('=') ? tv.slice(1) : tv;
      if (!val || (!inl && val.startsWith('-')))
        errors.push(D.SKILLS_OPTION_REQUIRES_VALUE({ option: raw, value: d.value ?? 'a value' }));
      else if (d.type === 'string' && d.single) {
        if (values[name] === undefined) values[name] = val;
        else if (!dups.has(name))
          (dups.add(name), errors.push(D.SKILLS_DUPLICATE_OPTION({ option: `--${name}` })));
      } else {
        const list = (values[name] ??= []) as string[];
        list.push(val);
        if (d.type === 'list' && !inl)
          while (tokens[i + 1]?.kind === 'positional') {
            const n = tokens[++i]!;
            if (n.kind === 'positional' && n.value) list.push(n.value);
          }
      }
    }
  }
  return { values: values as OptionValues<S>, positionals, unknown, errors };
}
export const throwFirstError = (e: Diagnostic[]): void => {
  if (e[0]) throw e[0];
};
export function verifyCliArgs<const S extends Spec>(
  args: string[],
  spec: S
): Pick<ParsedCliArgs<S>, 'values' | 'positionals'> {
  const { values, positionals, errors } = parseCliArgs(args, spec);
  throwFirstError(errors);
  return { values, positionals };
}

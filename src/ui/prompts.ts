import { AsyncLocalStorage } from 'node:async_hooks';
import type { Key } from 'node:readline';
import type { Readable } from 'node:stream';
import * as prompts from '@clack/prompts';
import { formatError, withWarnings } from '../diagnostics.ts';
import { pc } from './color.ts';

const quietMode = new AsyncLocalStorage<boolean>();
const clackMode = new AsyncLocalStorage<boolean>();
const noop = () => {};

export function withQuietOutput<T>(fn: () => Promise<T>): Promise<T> {
  return quietMode.run(true, fn);
}

/** Reserve stdout for one JSON array: route other output to stderr until `emit` prints `results`, also on exit. */
export function startJsonOutput(results: Array<Record<string, unknown>>): () => void {
  const originalWrite = process.stdout.write;
  process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
  let emitted = false;
  const emit = () => {
    if (emitted) return;
    emitted = true;
    process.removeListener('exit', emit);
    process.stdout.write = originalWrite;
    console.log(JSON.stringify(results, null, 2));
  };
  process.once('exit', emit);
  return emit;
}

export function isQuiet(): boolean {
  return quietMode.getStore() === true;
}

export function isInClackFlow(): boolean {
  return clackMode.getStore() === true;
}

/** Route `warn()` diagnostics and multiline warning details into Clack's `│` rail on stderr. */
export function withClackWarnings<T>(fn: () => T): T {
  if (isInClackFlow()) return fn();
  return clackMode.run(true, () =>
    withWarnings((warning) => {
      prompts.log.warn(formatError(warning), { output: process.stderr });
    }, fn)
  );
}

export function clackWarnDetail(message: string): void {
  prompts.log.message(message, { output: process.stderr });
}

function indentOutro(message: string, withGuide?: boolean): string {
  if (withGuide === false || !message.includes('\n')) return message;
  return message
    .split('\n')
    .map((line, index) => (index === 0 || line.length === 0 ? line : `   ${line}`))
    .join('\n');
}

export const silentSpinner = {
  start: noop,
  stop: noop,
  message: noop,
  clear: noop,
  isCancelled: false,
};

function suppressWhenQuiet<Args extends unknown[]>(
  getFn: () => (...args: Args) => void
): (...args: Args) => void {
  return (...args: Args) => {
    if (!isQuiet()) {
      getFn()(...args);
    }
  };
}

function stderrWhenQuiet<Fn extends (...args: any[]) => void>(
  getFn: () => Fn
): (...args: Parameters<Fn>) => void {
  return (...args: Parameters<Fn>) => {
    if (isQuiet()) {
      getFn()(args[0], { ...args[1], output: process.stderr });
    } else {
      getFn()(...args);
    }
  };
}

/** Suppressed in quiet mode; prompts and diagnostics stay visible. */
export const p = {
  ...prompts,
  intro: suppressWhenQuiet(() => prompts.intro),
  outro: suppressWhenQuiet(
    () => (message?: string, opts?: prompts.CommonOptions) =>
      prompts.outro(message === undefined ? undefined : indentOutro(message, opts?.withGuide), opts)
  ),
  cancel: stderrWhenQuiet(() => prompts.cancel),
  note: suppressWhenQuiet(() => prompts.note),
  spinner: (...args: Parameters<typeof prompts.spinner>) =>
    isQuiet() ? silentSpinner : prompts.spinner(...args),
  log: {
    ...prompts.log,
    info: suppressWhenQuiet(() => prompts.log.info),
    message: suppressWhenQuiet(() => prompts.log.message),
    step: suppressWhenQuiet(() => prompts.log.step),
    success: suppressWhenQuiet(() => prompts.log.success),
    warn: stderrWhenQuiet(() => prompts.log.warn),
    error: stderrWhenQuiet(() => prompts.log.error),
  },
};

export function logInfo(...args: Parameters<typeof console.log>): void {
  if (!isQuiet()) {
    console.log(...args);
  }
}

export function errorOutro(message: string): void {
  if (isQuiet()) {
    console.error(message);
  } else {
    prompts.outro(indentOutro(message));
  }
}

export function diagnosticDetail(message: string): void {
  if (isQuiet()) {
    prompts.log.message(message, { output: process.stderr });
  } else {
    prompts.log.message(message);
  }
}

export function formatRailSection(title: string, message: string): string {
  const indented = message
    .split('\n')
    .map((line) => (line.length > 0 ? `  ${line}` : ''))
    .join('\n');
  return `${title}\n${indented}`;
}

export function confirmationNote(message: string, title: string, required: boolean): void {
  if (!isQuiet() || required) {
    prompts.log.step(formatRailSection(title, message));
  }
}

export function securityNote(message: string, title: string): void {
  const formatted = formatRailSection(title, message);
  if (isQuiet()) {
    prompts.log.step(formatted, { output: process.stderr });
  } else {
    prompts.log.step(formatted);
  }
}

export function confirmationLines(title: string, lines: string[]): void {
  if (isQuiet()) {
    console.error([title, ...lines].join('\n'));
    return;
  }
  prompts.log.info(title);
  for (const line of lines) {
    prompts.log.message(line);
  }
}

export function agentDetectedNote(agentName: string, action: 'installing' | 'removing'): void {
  p.log.info(
    `${pc.bgCyan(pc.black(pc.bold(` ${agentName} `)))} Agent detected — ${action} non-interactively`
  );
}

export function configurePromptKeybindings(input: Readable = process.stdin): () => void {
  const normalize = (_text: string | undefined, key: Key | undefined): void => {
    if (!key?.ctrl || key.meta || key.shift || (key.name !== 'n' && key.name !== 'p')) return;

    // Rewrite Ctrl+N/Ctrl+P to down/up because Clack aliases cannot distinguish Ctrl+N from plain `n`.
    key.name = key.name === 'n' ? 'down' : 'up';
    delete key.sequence;
    key.ctrl = false;
  };

  input.prependListener('keypress', normalize);
  return () => input.removeListener('keypress', normalize);
}

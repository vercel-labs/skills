import { AsyncLocalStorage } from 'node:async_hooks';
import * as prompts from '@clack/prompts';
import { pc } from './color.ts';

const quietMode = new AsyncLocalStorage<boolean>();
const noop = () => {};
export const withQuietOutput = <T>(fn: () => Promise<T>): Promise<T> => quietMode.run(true, fn);
export const isQuiet = (): boolean => quietMode.getStore() === true;
export const silentSpinner = {
  start: noop,
  stop: noop,
  message: noop,
  clear: noop,
  isCancelled: false,
};

const callLoud =
  <A extends unknown[]>(get: () => (...args: A) => void) =>
  (...args: A): void => {
    if (!isQuiet()) get()(...args);
  };
const callStderrWhenQuiet =
  <F extends (...args: any[]) => void>(get: () => F) =>
  (...args: Parameters<F>): void =>
    isQuiet() ? get()(args[0], { ...args[1], output: process.stderr }) : get()(...args);

export const p = {
  ...prompts,
  intro: callLoud(() => prompts.intro),
  outro: callLoud(() => prompts.outro),
  cancel: callStderrWhenQuiet(() => prompts.cancel),
  note: callLoud(() => prompts.note),
  spinner: (...args: Parameters<typeof prompts.spinner>) =>
    isQuiet() ? silentSpinner : prompts.spinner(...args),
  log: {
    ...prompts.log,
    info: callLoud(() => prompts.log.info),
    message: callLoud(() => prompts.log.message),
    step: callLoud(() => prompts.log.step),
    success: callLoud(() => prompts.log.success),
    warn: callStderrWhenQuiet(() => prompts.log.warn),
    error: callStderrWhenQuiet(() => prompts.log.error),
  },
};

export const logInfo = (...args: Parameters<typeof console.log>): void => {
  if (!isQuiet()) console.log(...args);
};
export const errorOutro = (msg: string): void =>
  isQuiet() ? console.error(msg) : prompts.outro(msg);
export const diagnosticDetail = (msg: string): void =>
  isQuiet() ? prompts.log.message(msg, { output: process.stderr }) : prompts.log.message(msg);
export const confirmationNote = (msg: string, title: string, required: boolean): void => {
  if (!isQuiet() || required) prompts.note(msg, title);
};
export const securityNote = (msg: string, title: string): void =>
  isQuiet() ? prompts.note(msg, title, { output: process.stderr }) : prompts.note(msg, title);
export function confirmationLines(title: string, lines: string[]): void {
  if (isQuiet()) return console.error([title, ...lines].join('\n'));
  prompts.log.info(title);
  for (const line of lines) prompts.log.message(line);
}
export const agentDetectedNote = (agentName: string, action: 'installing' | 'removing'): void =>
  p.log.info(
    `${pc.bgCyan(pc.black(pc.bold(` ${agentName} `)))} Agent detected — ${action} non-interactively`
  );

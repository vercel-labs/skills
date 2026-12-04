import { AsyncLocalStorage } from 'node:async_hooks';
import type { Key } from 'node:readline';
import type { Readable } from 'node:stream';
import * as prompts from '@clack/prompts';
import { pc } from './color.ts';

const quietMode = new AsyncLocalStorage<boolean>();

/** Run one CLI command with informational output disabled, without changing API calls. */
export function withQuietOutput<T>(fn: () => Promise<T>): Promise<T> {
  return quietMode.run(true, fn);
}

export function isQuiet(): boolean {
  return quietMode.getStore() === true;
}

export const silentSpinner = {
  start: () => {},
  stop: () => {},
  message: () => {},
  clear: () => {},
  isCancelled: false,
};

/** Informational output is suppressed in quiet mode; prompts and diagnostics remain visible. */
export const p = {
  ...prompts,
  intro: (...args: Parameters<typeof prompts.intro>) => {
    if (!isQuiet()) prompts.intro(...args);
  },
  outro: (...args: Parameters<typeof prompts.outro>) => {
    if (!isQuiet()) prompts.outro(...args);
  },
  cancel: (...args: Parameters<typeof prompts.cancel>) => {
    if (isQuiet()) prompts.cancel(args[0], { ...args[1], output: process.stderr });
    else prompts.cancel(...args);
  },
  note: (...args: Parameters<typeof prompts.note>) => {
    if (!isQuiet()) prompts.note(...args);
  },
  spinner: (...args: Parameters<typeof prompts.spinner>) =>
    isQuiet() ? silentSpinner : prompts.spinner(...args),
  log: {
    ...prompts.log,
    info: (...args: Parameters<typeof prompts.log.info>) => {
      if (!isQuiet()) prompts.log.info(...args);
    },
    message: (...args: Parameters<typeof prompts.log.message>) => {
      if (!isQuiet()) prompts.log.message(...args);
    },
    step: (...args: Parameters<typeof prompts.log.step>) => {
      if (!isQuiet()) prompts.log.step(...args);
    },
    success: (...args: Parameters<typeof prompts.log.success>) => {
      if (!isQuiet()) prompts.log.success(...args);
    },
    warn: (...args: Parameters<typeof prompts.log.warn>) => {
      if (isQuiet()) prompts.log.warn(args[0], { ...args[1], output: process.stderr });
      else prompts.log.warn(...args);
    },
    error: (...args: Parameters<typeof prompts.log.error>) => {
      if (isQuiet()) prompts.log.error(args[0], { ...args[1], output: process.stderr });
      else prompts.log.error(...args);
    },
  },
};

export function logInfo(...args: Parameters<typeof console.log>): void {
  if (!isQuiet()) console.log(...args);
}

/** Errors that normally accompany a spinner outro need their own stderr channel. */
export function errorOutro(message: string): void {
  if (isQuiet()) console.error(message);
  else prompts.outro(message);
}

/** Keep multi-line diagnostic details visible without changing normal output. */
export function diagnosticDetail(message: string): void {
  if (isQuiet()) prompts.log.message(message, { output: process.stderr });
  else prompts.log.message(message);
}

/** Show safety-relevant context when quiet mode still requires confirmation. */
export function confirmationNote(message: string, title: string, required: boolean): void {
  if (!isQuiet() || required) prompts.note(message, title);
}

/** Audit results remain visible in quiet mode because they may include risks. */
export function securityNote(message: string, title: string): void {
  if (isQuiet()) prompts.note(message, title, { output: process.stderr });
  else prompts.note(message, title);
}

/** Preserve removal targets before asking for confirmation in quiet mode. */
export function confirmationLines(title: string, lines: string[]): void {
  if (isQuiet()) {
    console.error([title, ...lines].join('\n'));
  } else {
    prompts.log.info(title);
    for (const line of lines) prompts.log.message(line);
  }
}

/** Tell the user an AI agent was detected, so the command runs without prompts. */
export function agentDetectedNote(agentName: string, action: 'installing' | 'removing'): void {
  p.log.info(
    `${pc.bgCyan(pc.black(pc.bold(` ${agentName} `)))} Agent detected — ${action} non-interactively`
  );
}

/** Normalize Ctrl+P/Ctrl+N before prompts handle input, including Clack prompts. */
export function configurePromptKeybindings(input: Readable = process.stdin): () => void {
  const normalize = (_text: string | undefined, key: Key | undefined): void => {
    if (!key?.ctrl || key.meta || key.shift || (key.name !== 'n' && key.name !== 'p')) return;

    // Clack's aliases only match key names, so they cannot distinguish Ctrl+N
    // from plain n, which must remain available for search and yes/no answers.
    key.name = key.name === 'n' ? 'down' : 'up';
    delete key.sequence;
    key.ctrl = false;
  };

  input.prependListener('keypress', normalize);
  return () => input.removeListener('keypress', normalize);
}

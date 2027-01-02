import './env.ts';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { format } from 'node:util';
import { searchMultiselect, type SearchMultiselectOptions } from '../src/ui/search-multiselect.ts';
import { resolveTerminalFrame, stripAnsi } from './ansi.ts';
import { sceneSnapshotKey, type PreviewScene, type SceneCapture } from './types.ts';

export const DEFAULT_COLUMNS = 100;
export const DEFAULT_ROWS = 40;

const PREVIEW_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(PREVIEW_DIR, '..');
const CLI_ENTRY = join(REPO_ROOT, 'src', 'cli.ts');

/**
 * Matches Windows backslash-separated filesystem paths rooted at normalized home/project
 * prefixes, dot-relative paths, agent dirs, or `node_modules` without touching ANSI escapes.
 */
const WINDOWS_PATH_PATTERN =
  /(?:~\/project|~|\.\.?|\.agents|\.claude|\.cursor|\.windsurf|\.roo|\.kilocode|\.trae|node_modules)(?:\\[^\s,)'"`\x1b]+)+/g;

export type PromptKeyName =
  'up' | 'down' | 'left' | 'right' | 'space' | 'return' | 'escape' | 'backspace' | 'tab';

export type PromptStep =
  | { type: 'key'; name: PromptKeyName }
  | { type: 'text'; value: string }
  | { type: 'ctrl'; name: 'a' | 'c' | 'n' | 'p' };

const KEY_SEQUENCES: Record<PromptKeyName, string> = {
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
  space: ' ',
  return: '\r',
  escape: '\x1b',
  backspace: '\x7f',
  tab: '\t',
};

const CTRL_SEQUENCES: Record<'a' | 'c' | 'n' | 'p', string> = {
  a: '\x01',
  c: '\x03',
  n: '\x0e',
  p: '\x10',
};

const ISOLATED_ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'ASTRBOT_ROOT',
  'AUTOHAND_HOME',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'FLATPAK_XDG_CONFIG_HOME',
  'GROK_HOME',
  'HERMES_HOME',
  'REASONIX_HOME',
  'SARVAM_HOME',
  'VIBE_HOME',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'SKILLS_CONFIG',
] as const;

const CLI_ENV_PASSTHROUGH = [
  'PATH',
  'Path',
  'PATHEXT',
  'SystemRoot',
  'ComSpec',
  'WINDIR',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
] as const;

function nextTick(ms = 10): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function setStdoutDimensions(columns: number, rows: number): () => void {
  const originalColumns = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  const originalRows = Object.getOwnPropertyDescriptor(process.stdout, 'rows');

  Object.defineProperty(process.stdout, 'columns', {
    configurable: true,
    writable: true,
    value: columns,
  });
  Object.defineProperty(process.stdout, 'rows', {
    configurable: true,
    writable: true,
    value: rows,
  });

  return () => {
    if (originalColumns) {
      Object.defineProperty(process.stdout, 'columns', originalColumns);
    } else {
      delete (process.stdout as { columns?: number }).columns;
    }
    if (originalRows) {
      Object.defineProperty(process.stdout, 'rows', originalRows);
    } else {
      delete (process.stdout as { rows?: number }).rows;
    }
  };
}

/**
 * Capture `console.log`/`warn`/`error` and `process.stdout`/`stderr.write`
 * deterministically across both plain Node and Vitest workers.
 */
export async function captureConsole(
  fn: () => Promise<void> | void,
  options: { columns?: number; rows?: number } = {}
): Promise<string> {
  const columns = options.columns ?? DEFAULT_COLUMNS;
  const rows = options.rows ?? DEFAULT_ROWS;
  const chunks: string[] = [];

  const restoreDimensions = setStdoutDimensions(columns, rows);
  const originalStdoutWrite = process.stdout.write.bind(process.stdout);
  const originalStderrWrite = process.stderr.write.bind(process.stderr);
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  const originalExitCode = process.exitCode;

  const pushChunk = (chunk: string | Uint8Array): boolean => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
    return true;
  };

  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    pushChunk(chunk);
    const cb = rest.find((arg) => typeof arg === 'function') as (() => void) | undefined;
    cb?.();
    return true;
  }) as typeof process.stdout.write;

  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    pushChunk(chunk);
    const cb = rest.find((arg) => typeof arg === 'function') as (() => void) | undefined;
    cb?.();
    return true;
  }) as typeof process.stderr.write;

  console.log = (...args: unknown[]) => {
    chunks.push(`${format(...args)}\n`);
  };
  console.warn = (...args: unknown[]) => {
    chunks.push(`${format(...args)}\n`);
  };
  console.error = (...args: unknown[]) => {
    chunks.push(`${format(...args)}\n`);
  };

  try {
    await fn();
  } finally {
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
    process.exitCode = originalExitCode;
    restoreDimensions();
  }

  return chunks.join('');
}

/**
 * Execute the real `src/cli.ts` entrypoint in a clean, agent-free environment
 * with `FORCE_COLOR=1` and capture its exact ANSI output.
 */
export function captureCli(
  args: string[],
  options: { columns?: number; env?: Record<string, string> } = {}
): string {
  const columns = options.columns ?? DEFAULT_COLUMNS;
  const env: NodeJS.ProcessEnv = {};
  for (const key of CLI_ENV_PASSTHROUGH) {
    const val = process.env[key];
    if (val !== undefined) env[key] = val;
  }
  env.FORCE_COLOR = '1';
  env.DISABLE_TELEMETRY = '1';
  env.TERM = 'xterm-256color';
  env.WT_SESSION = '1';
  env.COLUMNS = String(columns);
  Object.assign(env, options.env);

  const scratch = mkdtempSync(join(tmpdir(), 'skills-cli-preview-'));
  try {
    env.HOME = scratch;
    env.USERPROFILE = scratch;
    return execFileSync(process.execPath, [CLI_ENTRY, ...args], {
      cwd: scratch,
      env,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Run the real `searchMultiselect` component from `src/ui/search-multiselect.ts`,
 * drive simulated keyboard steps, capture the rendered ANSI frame at the target
 * state, and cleanly tear down stdin listeners.
 */
export async function captureSearchMultiselect<T>(
  options: SearchMultiselectOptions<T>,
  steps: readonly PromptStep[] = [],
  config: {
    columns?: number;
    rows?: number;
    expectSettled?: boolean;
  } = {}
): Promise<string> {
  const columns = config.columns ?? DEFAULT_COLUMNS;
  const rows = config.rows ?? DEFAULT_ROWS;
  const chunks: string[] = [];

  const originalStdinDescriptor = Object.getOwnPropertyDescriptor(process, 'stdin');
  const fakeStdin = new PassThrough();
  Object.defineProperty(process, 'stdin', {
    configurable: true,
    value: fakeStdin,
  });

  const restoreDimensions = setStdoutDimensions(columns, rows);
  const originalStdoutWrite = process.stdout.write.bind(process.stdout);

  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
    const cb = rest.find((arg) => typeof arg === 'function') as (() => void) | undefined;
    cb?.();
    return true;
  }) as typeof process.stdout.write;

  let settled = false;
  let capturedSnapshot = '';

  try {
    const promptPromise = searchMultiselect(options).then((result) => {
      settled = true;
      return result;
    });

    for (const step of steps) {
      if (step.type === 'key') {
        const sequence = KEY_SEQUENCES[step.name];
        fakeStdin.emit('keypress', sequence, { name: step.name, sequence });
      } else if (step.type === 'text') {
        for (const ch of step.value) {
          fakeStdin.emit('keypress', ch, { name: ch, sequence: ch });
        }
      } else if (step.type === 'ctrl') {
        const sequence = CTRL_SEQUENCES[step.name];
        fakeStdin.emit('keypress', sequence, { name: step.name, ctrl: true, sequence });
      }
    }

    await nextTick(5);

    if (config.expectSettled === false && settled) {
      throw new Error('Expected searchMultiselect prompt to remain active, but it settled.');
    }
    if (config.expectSettled === true && !settled) {
      throw new Error('Expected searchMultiselect prompt to settle, but it remained active.');
    }

    capturedSnapshot = chunks.join('');

    if (!settled) {
      fakeStdin.emit('keypress', '\x1b', { name: 'escape', sequence: '\x1b' });
      await promptPromise;
    } else {
      await promptPromise;
    }
  } finally {
    fakeStdin.destroy();
    if (originalStdinDescriptor) {
      Object.defineProperty(process, 'stdin', originalStdinDescriptor);
    }
    process.stdout.write = originalStdoutWrite;
    restoreDimensions();
  }

  return capturedSnapshot;
}

export interface ClackStreams {
  input: PassThrough;
  output: PassThrough & {
    columns: number;
    rows: number;
    isTTY: boolean;
    hasColors: () => boolean;
    getColorDepth: () => number;
  };
  signal: AbortSignal;
}

/**
 * Run a real `@clack/prompts` prompt using isolated `PassThrough` `input` & `output`
 * streams, drive simulated keystrokes, and capture the exact rendered frame without
 * touching `process.stdin`.
 */
export async function captureClackPrompt<T>(
  runPrompt: (streams: ClackStreams) => Promise<T>,
  steps: readonly PromptStep[] = [],
  config: {
    columns?: number;
    rows?: number;
  } = {}
): Promise<string> {
  const columns = config.columns ?? DEFAULT_COLUMNS;
  const rows = config.rows ?? DEFAULT_ROWS;
  const input = new PassThrough();
  const output = new PassThrough() as ClackStreams['output'];
  output.columns = columns;
  output.rows = rows;
  output.isTTY = true;
  output.hasColors = () => true;
  output.getColorDepth = () => 8;

  const controller = new AbortController();
  const chunks: string[] = [];
  output.on('data', (chunk: Buffer | string) => {
    chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf-8'));
  });

  let settled = false;
  let capturedSnapshot = '';

  try {
    const promptPromise = runPrompt({ input, output, signal: controller.signal }).then((res) => {
      settled = true;
      return res;
    });

    await nextTick(10);

    for (const step of steps) {
      if (step.type === 'key') {
        const sequence = KEY_SEQUENCES[step.name];
        input.emit('keypress', sequence, { name: step.name, sequence });
      } else if (step.type === 'text') {
        for (const ch of step.value) {
          input.emit('keypress', ch, { name: ch, sequence: ch });
        }
      } else if (step.type === 'ctrl') {
        const sequence = CTRL_SEQUENCES[step.name];
        input.emit('keypress', sequence, { name: step.name, ctrl: true, sequence });
      }
      await nextTick(10);
    }

    capturedSnapshot = chunks.join('');

    if (!settled) {
      controller.abort();
      await promptPromise;
    } else {
      await promptPromise;
    }
  } finally {
    input.destroy();
    output.destroy();
  }

  return capturedSnapshot;
}

export interface IsolatedWorkspace {
  rootDir: string;
  homeDir: string;
  projectDir: string;
}

/**
 * Execute `fn` inside a throwaway `homeDir` + `projectDir` with isolated agent/config
 * environment variables and `process.cwd()` pointing at `projectDir`.
 */
export async function withIsolatedWorkspace<T>(
  fn: (workspace: IsolatedWorkspace) => Promise<T>
): Promise<T> {
  const rootDir = mkdtempSync(join(tmpdir(), 'skills-cli-preview-ws-'));
  const homeDir = join(rootDir, 'home');
  const projectDir = join(rootDir, 'project');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });

  const previousCwd = process.cwd();
  const previousEnv = new Map<string, string | undefined>();
  for (const key of ISOLATED_ENV_KEYS) {
    previousEnv.set(key, process.env[key]);
    delete process.env[key];
  }

  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  process.env.XDG_CONFIG_HOME = join(homeDir, '.config');
  process.env.XDG_DATA_HOME = join(homeDir, '.local', 'share');
  process.env.XDG_CACHE_HOME = join(homeDir, '.cache');
  process.env.XDG_STATE_HOME = join(homeDir, '.local', 'state');

  process.chdir(projectDir);
  try {
    return await fn({ rootDir, homeDir, projectDir });
  } finally {
    process.chdir(previousCwd);
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(rootDir, { recursive: true, force: true });
  }
}

/**
 * Deterministically normalize line endings, temp directories, and Windows path separators
 * so snapshots stay byte-identical across Linux, macOS, and Windows.
 */
export function normalizeOutput(
  output: string,
  replacements: ReadonlyArray<[from: string, to: string]> = []
): string {
  let result = output.replace(/\r\n/g, '\n');

  // Sort longest paths first so nested paths (e.g. projectDir) replace before parent dirs.
  const sorted = [...replacements].sort((a, b) => b[0].length - a[0].length);
  for (const [from, to] of sorted) {
    if (!from) continue;
    const posixFrom = from.replaceAll('\\', '/');
    const winFrom = from.replaceAll('/', '\\');
    result = result.replaceAll(from, to);
    if (posixFrom !== from) result = result.replaceAll(posixFrom, to);
    if (winFrom !== from) result = result.replaceAll(winFrom, to);
  }

  // Normalize Windows backslash separators inside filesystem paths (`.\.agents\...`, `~/project\...`, etc.).
  result = result.replace(WINDOWS_PATH_PATTERN, (match) => match.replaceAll('\\', '/'));

  return result;
}

export async function runScene(scene: PreviewScene): Promise<SceneCapture> {
  const columns = scene.columns ?? DEFAULT_COLUMNS;
  const raw = await scene.render();
  const ansi = normalizeOutput(resolveTerminalFrame(raw, scene.wrap ? columns : undefined));
  const text = stripAnsi(ansi);
  return {
    meta: {
      id: scene.id,
      group: scene.group,
      title: scene.title,
      description: scene.description,
      columns,
    },
    ansi,
    text,
    snapshotKey: sceneSnapshotKey(scene.id),
  };
}

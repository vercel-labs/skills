import { execFile, spawnSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';
import { stripTerminalEscapes } from '../skills/sanitize.ts';

// const PROJECT_ROOT = join(import.meta.dirname, '..');
const DEFAULT_CLI_PATH = join(import.meta.dirname, '..', 'cli.ts');
const execFileAsync = promisify(execFile);

function getCliPath(): string {
  return process.env.SKILLS_TEST_CLI_PATH || DEFAULT_CLI_PATH;
}

function withTestCompileCache(
  testEnv: NodeJS.ProcessEnv,
  overrides?: Record<string, string>
): NodeJS.ProcessEnv {
  const compileCache = process.env.SKILLS_TEST_COMPILE_CACHE;
  if (compileCache && !overrides?.NODE_COMPILE_CACHE && !overrides?.NODE_DISABLE_COMPILE_CACHE) {
    return { ...testEnv, NODE_COMPILE_CACHE: compileCache };
  }
  return testEnv;
}

// CLI subprocesses only inherit OS/runtime essentials. Everything else (agent markers, CI flags,
// proxies, tokens, XDG and agent home overrides) is dropped so tests behave the same in any
// shell, agent session or CI. Pass per-test variables through `overrides`. E2E tests keep their
// own, network-aware allowlist in e2e/env.ts.
const CLI_TEST_ENV_PASSTHROUGH = new Set(
  [
    'PATH',
    'Path',
    'PATHEXT',
    'SystemRoot',
    'ComSpec',
    'WINDIR',
    'HOME',
    'USERPROFILE',
    'HOMEDRIVE',
    'HOMEPATH',
    'APPDATA',
    'LOCALAPPDATA',
    'TMPDIR',
    'TEMP',
    'TMP',
    'LANG',
    'LC_ALL',
    'TERM',
    'TZ',
    'SHELL',
    'USER',
    'USERNAME',
  ].map((name) => name.toUpperCase())
);

// Variables that make in-process code detect an agent session or a CI run. For tests that do not
// spawn the CLI and therefore cannot rely on the allowlist above.
const AMBIENT_AGENT_ENV_VARS = new Set([
  'AI_AGENT',
  'ANTIGRAVITY_AGENT',
  'AUGMENT_AGENT',
  'CLAUDE_CODE',
  'CLAUDE_CODE_IS_COWORK',
  'CLAUDECODE',
  'CODEX_CI',
  'CODEX_SANDBOX',
  'CODEX_THREAD_ID',
  'COPILOT_ALLOW_ALL',
  'COPILOT_GITHUB_TOKEN',
  'COPILOT_MODEL',
  'CURSOR_AGENT',
  'CURSOR_EXTENSION_HOST_ROLE',
  'CURSOR_TRACE_ID',
  'GEMINI_CLI',
  'REPL_ID',
  'CI',
  'GITHUB_ACTIONS',
  'GITLAB_CI',
  'CIRCLECI',
  'TRAVIS',
  'BUILDKITE',
  'JENKINS_URL',
  'TEAMCITY_VERSION',
]);
const AMBIENT_AGENT_ENV_PREFIX = /^(OPENCODE|CLAUDE|CODEX|CURSOR|COPILOT)/i;

/** Names in `env` that mark the surrounding agent session or CI run. */
export function ambientAgentEnvKeys(env: NodeJS.ProcessEnv = process.env): string[] {
  return Object.keys(env).filter(
    (name) => AMBIENT_AGENT_ENV_VARS.has(name.toUpperCase()) || AMBIENT_AGENT_ENV_PREFIX.test(name)
  );
}

export function createCliTestEnvironment(overrides?: Record<string, string>): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => CLI_TEST_ENV_PASSTHROUGH.has(name.toUpperCase()))
  );

  return { ...env, ...overrides };
}

export function stripAnsi(str: string): string {
  return stripTerminalEscapes(str);
}

export function stripLogo(str: string): string {
  return str
    .split('\n')
    .filter((line) => !line.includes('███') && !line.includes('╔') && !line.includes('╚'))
    .join('\n')
    .replace(/^\n+/, '');
}

export function hasLogo(str: string): boolean {
  return str.includes('███') || str.includes('╔') || str.includes('╚');
}

export function createTestHomeEnvironment(home: string): Record<string, string> {
  return {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    XDG_CACHE_HOME: join(home, '.cache'),
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    CODEX_HOME: join(home, '.codex'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    VIBE_HOME: join(home, '.vibe'),
    HERMES_HOME: join(home, '.hermes'),
    AUTOHAND_HOME: join(home, '.autohand'),
    GROK_HOME: join(home, '.grok'),
    SARVAM_HOME: join(home, '.sarvam'),
    FLATPAK_XDG_CONFIG_HOME: join(home, '.var', 'app'),
    DISABLE_TELEMETRY: '1',
  };
}

function createIsolatedTestEnvironment(overrides?: Record<string, string>): {
  env: NodeJS.ProcessEnv;
  temporaryHome: string;
} {
  const temporaryHome = mkdtempSync(join(tmpdir(), 'skills-cli-test-home-'));
  const home = overrides?.HOME || overrides?.USERPROFILE || temporaryHome;

  return {
    temporaryHome,
    env: {
      ...createCliTestEnvironment(),
      ...createTestHomeEnvironment(home),
      ...overrides,
    },
  };
}

export function runCli(
  args: string[],
  cwd?: string,
  env?: Record<string, string>,
  timeout?: number,
  input?: string
): { stdout: string; stderr: string; exitCode: number } {
  const { env: testEnv, temporaryHome } = createIsolatedTestEnvironment(env);

  try {
    const result = spawnSync(process.execPath, [getCliPath(), ...args], {
      encoding: 'utf-8',
      cwd,
      input,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: withTestCompileCache(testEnv, env),
      timeout: timeout ?? 30000,
    });
    return {
      stdout: stripAnsi(result.stdout || ''),
      stderr: stripAnsi(result.stderr || ''),
      exitCode: result.status ?? 1,
    };
  } finally {
    rmSync(temporaryHome, { recursive: true, force: true });
  }
}

/** Run the CLI without blocking the event loop, for tests with local servers. */
export async function runCliAsync(
  args: string[],
  cwd?: string,
  env?: Record<string, string>,
  timeout?: number
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const { env: testEnv, temporaryHome } = createIsolatedTestEnvironment(env);

  try {
    try {
      const result = await execFileAsync(process.execPath, [getCliPath(), ...args], {
        encoding: 'utf-8',
        cwd,
        env: withTestCompileCache(testEnv, env),
        timeout: timeout ?? 30000,
      });
      return { stdout: stripAnsi(result.stdout), stderr: stripAnsi(result.stderr), exitCode: 0 };
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string; code?: number | string };
      return {
        stdout: stripAnsi(failure.stdout ?? ''),
        stderr: stripAnsi(failure.stderr ?? ''),
        exitCode: typeof failure.code === 'number' ? failure.code : 1,
      };
    }
  } finally {
    rmSync(temporaryHome, { recursive: true, force: true });
  }
}

export function runCliOutput(args: string[], cwd?: string): string {
  const result = runCli(args, cwd);
  return result.stdout || result.stderr;
}

export function runCliWithInput(
  args: string[],
  input: string,
  cwd?: string,
  env?: Record<string, string>
): { stdout: string; stderr: string; exitCode: number } {
  return runCli(args, cwd, env, undefined, input + '\n');
}

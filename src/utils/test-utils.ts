import { execFile, spawnSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';
import { stripTerminalEscapes } from '../skills/sanitize.ts';

const CLI_PATH = join(import.meta.dirname, '..', 'cli.ts');
const execFileAsync = promisify(execFile);
const LOGO_RE = /███|╔|╚/;
const splitSet = (s: string) => new Set(s.split(' '));
const CLI_TEST_ENV_PASSTHROUGH = splitSet(
  'PATH PATHEXT SYSTEMROOT COMSPEC WINDIR HOME USERPROFILE HOMEDRIVE HOMEPATH APPDATA LOCALAPPDATA TMPDIR TEMP TMP LANG LC_ALL TERM TZ SHELL USER USERNAME'
);
const AMBIENT_AGENT_ENV_VARS = splitSet(
  'AI_AGENT ANTIGRAVITY_AGENT AUGMENT_AGENT CLAUDE_CODE CLAUDE_CODE_IS_COWORK CLAUDECODE CODEX_CI CODEX_SANDBOX CODEX_THREAD_ID COPILOT_ALLOW_ALL COPILOT_GITHUB_TOKEN COPILOT_MODEL CURSOR_AGENT CURSOR_EXTENSION_HOST_ROLE CURSOR_TRACE_ID GEMINI_CLI REPL_ID CI GITHUB_ACTIONS GITLAB_CI CIRCLECI TRAVIS BUILDKITE JENKINS_URL TEAMCITY_VERSION'
);
const AMBIENT_AGENT_ENV_PREFIX = /^(OPENCODE|CLAUDE|CODEX|CURSOR|COPILOT)/i;
const HOME_SUBDIRS =
  'XDG_CONFIG_HOME=.config XDG_DATA_HOME=.local/share XDG_STATE_HOME=.local/state XDG_CACHE_HOME=.cache APPDATA=AppData/Roaming LOCALAPPDATA=AppData/Local CODEX_HOME=.codex CLAUDE_CONFIG_DIR=.claude VIBE_HOME=.vibe HERMES_HOME=.hermes AUTOHAND_HOME=.autohand GROK_HOME=.grok SARVAM_HOME=.sarvam FLATPAK_XDG_CONFIG_HOME=.var/app'
    .split(' ')
    .map((e) => e.split('=') as [string, string]);

export const ambientAgentEnvKeys = (env: NodeJS.ProcessEnv = process.env): string[] =>
  Object.keys(env).filter(
    (n) => AMBIENT_AGENT_ENV_VARS.has(n.toUpperCase()) || AMBIENT_AGENT_ENV_PREFIX.test(n)
  );
export const createCliTestEnvironment = (
  overrides?: Record<string, string>
): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(([k]) => CLI_TEST_ENV_PASSTHROUGH.has(k.toUpperCase()))
  ),
  ...overrides,
});
export const stripAnsi = (str: string): string => stripTerminalEscapes(str);
export const hasLogo = (str: string): boolean => LOGO_RE.test(str);
export const stripLogo = (str: string): string =>
  str
    .split('\n')
    .filter((l) => !LOGO_RE.test(l))
    .join('\n')
    .replace(/^\n+/, '');
export const createTestHomeEnvironment = (home: string): Record<string, string> => ({
  HOME: home,
  USERPROFILE: home,
  ...Object.fromEntries(HOME_SUBDIRS.map(([k, p]) => [k, join(home, ...p.split('/'))])),
  DISABLE_TELEMETRY: '1',
});

function createIsolatedTestEnvironment(overrides?: Record<string, string>) {
  const temporaryHome = mkdtempSync(join(tmpdir(), 'skills-cli-test-home-'));
  const home = overrides?.HOME || overrides?.USERPROFILE || temporaryHome;
  return {
    temporaryHome,
    env: { ...createCliTestEnvironment(), ...createTestHomeEnvironment(home), ...overrides },
  };
}

type CliResult = { stdout: string; stderr: string; exitCode: number };

export function runCli(
  args: string[],
  cwd?: string,
  env?: Record<string, string>,
  timeout = 30000,
  input?: string
): CliResult {
  const { env: testEnv, temporaryHome } = createIsolatedTestEnvironment(env);
  try {
    const r = spawnSync(process.execPath, [CLI_PATH, ...args], {
      encoding: 'utf-8',
      cwd,
      input,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: testEnv,
      timeout,
    });
    return {
      stdout: stripAnsi(r.stdout || ''),
      stderr: stripAnsi(r.stderr || ''),
      exitCode: r.status ?? 1,
    };
  } finally {
    rmSync(temporaryHome, { recursive: true, force: true });
  }
}

export async function runCliAsync(
  args: string[],
  cwd?: string,
  env?: Record<string, string>,
  timeout = 30000
): Promise<CliResult> {
  const { env: testEnv, temporaryHome } = createIsolatedTestEnvironment(env);
  try {
    const r = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
      encoding: 'utf-8',
      cwd,
      env: testEnv,
      timeout,
    });
    return { stdout: stripAnsi(r.stdout), stderr: stripAnsi(r.stderr), exitCode: 0 };
  } catch (error) {
    const f = error as { stdout?: string; stderr?: string; code?: number | string };
    return {
      stdout: stripAnsi(f.stdout ?? ''),
      stderr: stripAnsi(f.stderr ?? ''),
      exitCode: typeof f.code === 'number' ? f.code : 1,
    };
  } finally {
    rmSync(temporaryHome, { recursive: true, force: true });
  }
}

export const runCliOutput = (args: string[], cwd?: string): string => {
  const r = runCli(args, cwd);
  return r.stdout || r.stderr;
};
export const runCliWithInput = (
  args: string[],
  input: string,
  cwd?: string,
  env?: Record<string, string>
): CliResult => runCli(args, cwd, env, undefined, input + '\n');

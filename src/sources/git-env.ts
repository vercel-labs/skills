import { execFileSync } from 'child_process';
import { devNull } from 'os';
import { isAbsolute, resolve } from 'path';

const CALLER_CONFIG_VARS = ['GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT'];
// Path-bearing Git variables are resolved relative to the caller's cwd before
// switching cwd into a cloned repository, so a relative value (such as
// `GIT_EXEC_PATH=.githooks`) can never resolve inside an untrusted clone.
const CALLER_PATH_VARS = new Set([
  'GIT_EXEC_PATH',
  'GIT_TEMPLATE_DIR',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
]);
// Path-bearing Git config keys carried via GIT_CONFIG_COUNT / GIT_CONFIG_PARAMETERS.
// Resolving relative values against the caller's cwd prevents a cloned repo from
// supplying e.g. `.template/config` during submodule checkout.
const CALLER_PATH_CONFIG_KEYS = new Set(['init.templatedir', 'include.path']);

function resolveCallerConfigPath(value: string): string {
  if (!value || value.startsWith('~') || isAbsolute(value)) return value;
  return resolve(value);
}

/**
 * Normalize relative paths for path-bearing keys in `GIT_CONFIG_PARAMETERS`
 * (space-separated single-quoted `'key=value'` pairs as formatted by Git).
 */
function normalizeConfigParameters(raw: string): string {
  return raw.replace(/'((?:[^'\\]|'\\''|\\.)*)'/g, (token, inner: string) => {
    const unquoted = inner.replace(/'\\''/g, "'");
    const eq = unquoted.indexOf('=');
    if (eq <= 0) return token;
    const key = unquoted.slice(0, eq);
    if (!CALLER_PATH_CONFIG_KEYS.has(key.toLowerCase())) return token;
    const value = unquoted.slice(eq + 1);
    const resolved = resolveCallerConfigPath(value);
    if (resolved === value) return token;
    return `'${key}=${resolved.replace(/'/g, "'\\''")}'`;
  });
}

const FALLBACK_REPO_LOCAL_VARS = new Set([
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_CONFIG',
  'GIT_DIR',
  'GIT_GRAFT_FILE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_OBJECT_DIRECTORY',
  'GIT_PREFIX',
  'GIT_REPLACE_REF_BASE',
  'GIT_SHALLOW_FILE',
  'GIT_WORK_TREE',
]);

let repoLocalVars: Set<string> | undefined;

const envKey = (name: string) => (process.platform === 'win32' ? name.toUpperCase() : name);

function getRepoLocalVars(): ReadonlySet<string> {
  if (repoLocalVars) return repoLocalVars;
  try {
    repoLocalVars = new Set(
      execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' })
        .trim()
        .split(/\s+/)
        .filter((name) => name && !CALLER_CONFIG_VARS.includes(name))
    );
    return repoLocalVars;
  } catch {
    return FALLBACK_REPO_LOCAL_VARS;
  }
}

export function gitEnvForOtherRepo(): NodeJS.ProcessEnv {
  const vars = getRepoLocalVars();
  const env: NodeJS.ProcessEnv = {};
  const keyToEnvName = new Map<string, string>();
  for (const [name, value] of Object.entries(process.env)) {
    const key = envKey(name);
    if (vars.has(key)) continue;
    keyToEnvName.set(key, name);
    if (key === 'GIT_CONFIG_PARAMETERS' && value) {
      env[name] = normalizeConfigParameters(value);
    } else {
      env[name] = value && CALLER_PATH_VARS.has(key) && !isAbsolute(value) ? resolve(value) : value;
    }
  }

  const countName = keyToEnvName.get('GIT_CONFIG_COUNT');
  const count = countName ? Number.parseInt(env[countName] ?? '', 10) : Number.NaN;
  if (Number.isFinite(count) && count > 0) {
    for (let i = 0; i < Math.min(count, 1000); i++) {
      const kName = keyToEnvName.get(`GIT_CONFIG_KEY_${i}`);
      const vName = keyToEnvName.get(`GIT_CONFIG_VALUE_${i}`);
      if (!kName || !vName) continue;
      const configKey = env[kName]?.toLowerCase();
      const configValue = env[vName];
      if (configKey && CALLER_PATH_CONFIG_KEYS.has(configKey) && configValue) {
        env[vName] = resolveCallerConfigPath(configValue);
      }
    }
  }

  return env;
}

export const NO_REPO_EXECUTABLES = [`core.hooksPath=${devNull}`, 'core.fsmonitor=false'];

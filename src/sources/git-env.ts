import { execFileSync } from 'child_process';
import { devNull } from 'os';
import { isAbsolute, resolve } from 'path';

export interface GitConfigParameter {
  key: string;
  value?: string;
}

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

function isCallerPathConfigKey(key: string): boolean {
  const lower = key.toLowerCase();
  return (
    CALLER_PATH_CONFIG_KEYS.has(lower) ||
    (lower.startsWith('includeif.') &&
      lower.endsWith('.path') &&
      lower.length > 'includeif..path'.length)
  );
}

function resolveCallerConfigPath(value: string, baseCwd: string): string {
  if (!value || value.startsWith('~') || isAbsolute(value)) return value;
  return resolve(baseCwd, value);
}

function isGitSpace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

/**
 * Decode one single-quoted token according to Git's `sq_dequote_step` rules:
 * backslashes inside single quotes are literal, and `'\''` / `'\!'` re-enter
 * single quotes after emitting `'` or `!`.
 */
function readSingleQuotedToken(
  raw: string,
  start: number,
  allowTrailingEquals: boolean
): { value: string; next: number } | null {
  if (raw[start] !== "'") return null;
  let pos = start + 1;
  let value = '';
  while (pos < raw.length) {
    const ch = raw[pos++]!;
    if (ch !== "'") {
      value += ch;
      continue;
    }
    const after = raw[pos];
    if (after === undefined || isGitSpace(after) || (allowTrailingEquals && after === '=')) {
      return { value, next: pos };
    }
    if (after === '\\' && (raw[pos + 1] === "'" || raw[pos + 1] === '!') && raw[pos + 2] === "'") {
      value += raw[pos + 1]!;
      pos += 3;
      continue;
    }
    return null;
  }
  return null;
}

/**
 * Parse `GIT_CONFIG_PARAMETERS` using Git's `parse_config_env_list` grammar,
 * supporting both modern split-quoted entries (`'key'='value'`, `'key'=`) and
 * legacy single-token entries (`'key=value'`, `'key'`). Returns `null` if the
 * string is malformed so callers can fail closed.
 */
export function parseGitConfigParameters(raw: string): GitConfigParameter[] | null {
  if (raw === '') return [];
  const entries: GitConfigParameter[] = [];
  let pos = 0;

  while (pos < raw.length) {
    const first = readSingleQuotedToken(raw, pos, true);
    if (!first) return null;
    pos = first.next;

    if (raw[pos] === '=') {
      if (!first.value) return null;
      pos++;
      if (pos === raw.length || isGitSpace(raw[pos])) {
        entries.push({ key: first.value });
      } else {
        const second = readSingleQuotedToken(raw, pos, false);
        if (!second) return null;
        pos = second.next;
        entries.push({ key: first.value, value: second.value });
      }
    } else {
      const eq = first.value.indexOf('=');
      if (eq === -1) {
        if (!first.value) return null;
        entries.push({ key: first.value });
      } else if (eq === 0) {
        return null;
      } else {
        entries.push({ key: first.value.slice(0, eq), value: first.value.slice(eq + 1) });
      }
    }

    while (pos < raw.length && isGitSpace(raw[pos])) {
      pos++;
    }
  }

  return entries;
}

function sqQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''").replace(/!/g, "'\\!'")}'`;
}

function formatGitConfigParameters(entries: readonly GitConfigParameter[]): string {
  return entries
    .map(({ key, value }) =>
      value === undefined ? `${sqQuote(key)}=` : `${sqQuote(key)}=${sqQuote(value)}`
    )
    .join(' ');
}

/**
 * Normalize relative paths for path-bearing keys in `GIT_CONFIG_PARAMETERS`.
 * Returns `undefined` when the value cannot be parsed cleanly under Git's
 * quoting rules so callers drop it rather than forwarding un-rebased paths.
 */
function normalizeConfigParameters(raw: string, baseCwd: string): string | undefined {
  const entries = parseGitConfigParameters(raw);
  if (!entries) return undefined;
  const normalized = entries.map((entry) => {
    if (entry.value === undefined || !isCallerPathConfigKey(entry.key)) return entry;
    const resolved = resolveCallerConfigPath(entry.value, baseCwd);
    return resolved === entry.value ? entry : { key: entry.key, value: resolved };
  });
  return formatGitConfigParameters(normalized);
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

export function gitEnvForOtherRepo(baseCwd = process.cwd()): NodeJS.ProcessEnv {
  const vars = getRepoLocalVars();
  const env: NodeJS.ProcessEnv = {};
  const keyToEnvName = new Map<string, string>();
  for (const [name, value] of Object.entries(process.env)) {
    const key = envKey(name);
    if (vars.has(key)) continue;
    keyToEnvName.set(key, name);
    if (key === 'GIT_CONFIG_PARAMETERS' && value) {
      const normalized = normalizeConfigParameters(value, baseCwd);
      if (normalized !== undefined) {
        env[name] = normalized;
      }
    } else {
      env[name] =
        value && CALLER_PATH_VARS.has(key) && !isAbsolute(value) ? resolve(baseCwd, value) : value;
    }
  }

  const countName = keyToEnvName.get('GIT_CONFIG_COUNT');
  const count = countName ? Number.parseInt(env[countName] ?? '', 10) : Number.NaN;
  if (Number.isFinite(count) && count > 0) {
    for (const [key, kName] of keyToEnvName) {
      const match = /^GIT_CONFIG_KEY_(0|[1-9]\d*)$/.exec(key);
      if (!match) continue;
      const index = Number.parseInt(match[1]!, 10);
      if (index >= count) continue;
      const vName = keyToEnvName.get(`GIT_CONFIG_VALUE_${match[1]}`);
      if (!vName) continue;
      const configKey = env[kName];
      const configValue = env[vName];
      if (configKey && configValue && isCallerPathConfigKey(configKey)) {
        env[vName] = resolveCallerConfigPath(configValue, baseCwd);
      }
    }
  }

  return env;
}

export const NO_REPO_EXECUTABLES = [`core.hooksPath=${devNull}`, 'core.fsmonitor=false'];

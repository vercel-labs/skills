import { execFileSync } from 'child_process';
import { devNull } from 'os';

const CALLER_CONFIG_VARS = ['GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT'];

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
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !vars.has(envKey(name)))
  );
}

export const NO_REPO_EXECUTABLES = [`core.hooksPath=${devNull}`, 'core.fsmonitor=false'];

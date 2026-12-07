import { execFileSync } from 'child_process';
import { devNull } from 'os';

const CALLER_CONFIG_VARS = ['GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT'];

let repoLocalVars: Set<string> | undefined;

const envKey = (name: string) => (process.platform === 'win32' ? name.toUpperCase() : name);

export function gitEnvForOtherRepo(): NodeJS.ProcessEnv {
  repoLocalVars ??= new Set(
    execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' })
      .trim()
      .split(/\s+/)
      .filter((name) => !CALLER_CONFIG_VARS.includes(name))
  );
  const vars = repoLocalVars;
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !vars.has(envKey(name)))
  );
}

export const NO_REPO_EXECUTABLES = [`core.hooksPath=${devNull}`, 'core.fsmonitor=false'];

import { existsSync } from 'fs';
import { homedir } from 'os';
import { basename, dirname, join } from 'path';
import type { Diagnostic } from 'nostics';
import { diagnostics } from '../diagnostics.ts';

export const LOCAL_CONFIG_FILE = 'skills.config.yaml';
export const GLOBAL_CONFIG_FILE = 'config.yaml';
export const CONFIG_SCHEMA_URL = 'https://skills.sh/schemas/config.json';
export type DiscoveredConfigFile = { path: string; warning?: Diagnostic<unknown> };
export const getGlobalConfigDir = (env: NodeJS.ProcessEnv = process.env): string =>
  env.XDG_CONFIG_HOME?.trim()
    ? join(env.XDG_CONFIG_HOME.trim(), 'skills')
    : join(env.HOME?.trim() || env.USERPROFILE?.trim() || homedir(), '.config', 'skills');
export const getGlobalConfigPath = (env: NodeJS.ProcessEnv = process.env): string =>
  join(getGlobalConfigDir(env), GLOBAL_CONFIG_FILE);
export const getLocalConfigPath = (cwd?: string): string =>
  join(cwd || process.cwd(), LOCAL_CONFIG_FILE);
export const getYmlAliasPath = (p: string): string | null =>
  p.endsWith('.yaml') ? join(dirname(p), `${basename(p, '.yaml')}.yml`) : null;
export function discoverConfigFile(canonical: string): DiscoveredConfigFile | null {
  const yaml = existsSync(canonical);
  const ymlPath = getYmlAliasPath(canonical);
  const yml = ymlPath !== null && existsSync(ymlPath);
  if (yaml && yml && ymlPath)
    return {
      path: canonical,
      warning: diagnostics.SKILLS_CONFIG_DUPLICATE_FILE({ path: canonical, ignoredPath: ymlPath }),
    };
  return yaml ? { path: canonical } : yml && ymlPath ? { path: ymlPath } : null;
}

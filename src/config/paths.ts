import { existsSync } from 'fs';
import { homedir } from 'os';
import { dirname, join, basename } from 'path';
import type { Diagnostic } from 'nostics';
import { diagnostics } from '../diagnostics.ts';

export const LOCAL_CONFIG_FILE = 'skills.config.yaml';
export const GLOBAL_CONFIG_FILE = 'config.yaml';
export const CONFIG_SCHEMA_URL = 'https://skills.sh/schemas/config.json';

/** `$XDG_CONFIG_HOME/skills` or `~/.config/skills` across all platforms. */
export function getGlobalConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfigHome) {
    return join(xdgConfigHome, 'skills');
  }
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  return join(home, '.config', 'skills');
}

export function getGlobalConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getGlobalConfigDir(env), GLOBAL_CONFIG_FILE);
}

export function getLocalConfigPath(cwd?: string): string {
  return join(cwd || process.cwd(), LOCAL_CONFIG_FILE);
}

export function getYmlAliasPath(canonicalYamlPath: string): string | null {
  if (!canonicalYamlPath.endsWith('.yaml')) return null;
  return join(dirname(canonicalYamlPath), `${basename(canonicalYamlPath, '.yaml')}.yml`);
}

export interface DiscoveredConfigFile {
  path: string;
  warning?: Diagnostic<unknown>;
}

/** Locate `.yaml` or `.yml` config (warns with `SKILLS_CONFIG_DUPLICATE_FILE` and prefers `.yaml` if both exist). */
export function discoverConfigFile(canonicalPath: string): DiscoveredConfigFile | null {
  const yamlExists = existsSync(canonicalPath);
  const ymlPath = getYmlAliasPath(canonicalPath);
  const ymlExists = ymlPath !== null && existsSync(ymlPath);

  if (yamlExists && ymlExists && ymlPath) {
    return {
      path: canonicalPath,
      warning: diagnostics.SKILLS_CONFIG_DUPLICATE_FILE({
        path: canonicalPath,
        ignoredPath: ymlPath,
      }),
    };
  }
  if (yamlExists) return { path: canonicalPath };
  if (ymlExists && ymlPath) return { path: ymlPath };
  return null;
}

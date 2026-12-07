import { existsSync } from 'fs';
import { homedir } from 'os';
import { dirname, join, basename } from 'path';
import type { Diagnostic } from 'nostics';
import { diagnostics } from '../diagnostics.ts';

export const LOCAL_CONFIG_FILE = 'skills.config.yaml';
export const GLOBAL_CONFIG_FILE = 'config.yaml';
export const CONFIG_SCHEMA_URL = 'https://skills.sh/schemas/config.json';

/**
 * Global config directory: `$XDG_CONFIG_HOME/skills` when set, else `~/.config/skills`.
 * Uses `~/.config` consistently across platforms (matching `tests/xdg-config-paths.test.ts`).
 */
export function getGlobalConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfigHome) {
    return join(xdgConfigHome, 'skills');
  }
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  return join(home, '.config', 'skills');
}

/** Canonical path to the global config file (`~/.config/skills/config.yaml`). */
export function getGlobalConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getGlobalConfigDir(env), GLOBAL_CONFIG_FILE);
}

/** Canonical path to the local project config file (`<cwd>/skills.config.yaml`). */
export function getLocalConfigPath(cwd?: string): string {
  return join(cwd || process.cwd(), LOCAL_CONFIG_FILE);
}

/** Sibling `.yml` path for a canonical `.yaml` config path. */
export function getYmlAliasPath(canonicalYamlPath: string): string | null {
  if (!canonicalYamlPath.endsWith('.yaml')) return null;
  return join(dirname(canonicalYamlPath), `${basename(canonicalYamlPath, '.yaml')}.yml`);
}

export interface DiscoveredConfigFile {
  path: string;
  warning?: Diagnostic<unknown>;
}

/**
 * Find an existing config file at `canonicalPath` (`.yaml`) or its `.yml` alias.
 * When both exist, emits a `SKILLS_CONFIG_DUPLICATE_FILE` warning and uses `.yaml`.
 */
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

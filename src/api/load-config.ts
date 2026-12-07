import { loadConfigLayers } from '../config/loader.ts';
import { withWarnings } from '../diagnostics.ts';
import type { LoadConfigOptions, LoadConfigResult } from './types.ts';

/**
 * Explicitly load YAML configuration from local (`skills.config.yaml`) and/or
 * global (`$XDG_CONFIG_HOME/skills/config.yaml`) files plus curated environment
 * overrides.
 *
 * Operational APIs (`installSkills`, `detectAgents`, etc.) never read config
 * files implicitly; call `loadConfig()` and pass `config` to them to opt in.
 */
export async function loadConfig(options: LoadConfigOptions = {}): Promise<LoadConfigResult> {
  return withWarnings(options.onWarning, async () => {
    const loaded = await loadConfigLayers({
      cwd: options.cwd,
      local: options.local,
      global: options.global,
      path: options.path,
      env: options.env,
      onWarning: options.onWarning,
    });
    return Object.freeze({
      config: loaded.config,
      sources: loaded.sources,
      origins: loaded.origins,
    });
  });
}

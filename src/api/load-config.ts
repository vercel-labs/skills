import { loadConfigLayers } from '../config/loader.ts';
import { withWarnings } from '../diagnostics.ts';
import type { LoadConfigOptions, LoadConfigResult } from './types.ts';

export async function loadConfig(options: LoadConfigOptions = {}): Promise<LoadConfigResult> {
  return withWarnings(options.onWarning, async () => {
    const { config, sources, origins } = await loadConfigLayers(options);
    return Object.freeze({ config, sources, origins });
  });
}

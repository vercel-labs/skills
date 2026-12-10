import type { SkillsConfig } from '../api/types.ts';
import { setAuditPolicy } from '../security/audit-policy.ts';
import { setSubmodulesPolicy } from '../sources/git.ts';
import { parseWellKnownMaxIndexBytes, setWellKnownMaxIndexBytes } from '../sources/wellknown.ts';
import { setTelemetryEnabled } from '../utils/telemetry.ts';
import { loadConfigLayers, type LoadedConfigInternal } from './loader.ts';
import { normalizeAuditFields } from './schema.ts';

/**
 * Load YAML config layers for a CLI invocation unless `--no-config` is present.
 * Applies `telemetry`, `audit`, `git.submodules`, and `wellKnown.maxIndexSize`
 * defaults to the process singletons so every command respects them
 * consistently; explicit CLI flags override afterward.
 */
export async function loadCliConfig(
  args: readonly string[],
  options: {
    cwd?: string;
    noConfig?: boolean;
    noTelemetry?: boolean;
    auditOverride?: boolean;
  } = {}
): Promise<LoadedConfigInternal> {
  const noConfig = options.noConfig || args.includes('--no-config');
  const loaded = noConfig
    ? await loadConfigLayers({
        cwd: options.cwd,
        local: false,
        global: false,
        env: true,
      })
    : await loadConfigLayers({ cwd: options.cwd });

  applyRuntimeConfig(loaded.config, {
    noTelemetry: options.noTelemetry || args.includes('--no-telemetry'),
    auditOverride: options.auditOverride,
  });

  return loaded;
}

export function applyRuntimeConfig(
  config: SkillsConfig,
  overrides: { noTelemetry?: boolean; auditOverride?: boolean } = {}
): void {
  if (overrides.noTelemetry) {
    setTelemetryEnabled(false);
  } else if (config.telemetry !== undefined) {
    setTelemetryEnabled(config.telemetry);
  } else {
    setTelemetryEnabled(undefined);
  }

  const auditFields = normalizeAuditFields(config.audit);
  if (overrides.auditOverride === true) {
    setAuditPolicy({ forceEnabled: true, enabled: true, exclude: auditFields.exclude });
  } else if (overrides.auditOverride === false) {
    setAuditPolicy({ enabled: false, exclude: auditFields.exclude });
  } else if (auditFields.enabled !== undefined || auditFields.exclude !== undefined) {
    setAuditPolicy({ enabled: auditFields.enabled ?? true, exclude: auditFields.exclude });
  } else if (config.telemetry === false || overrides.noTelemetry) {
    // Decouple config telemetry opt-out from security audits.
    setAuditPolicy({ enabled: true });
  } else {
    setAuditPolicy(undefined);
  }

  setSubmodulesPolicy(config.git?.submodules);

  const maxIndexBytes = parseWellKnownMaxIndexBytes(config.wellKnown?.maxIndexSize);
  setWellKnownMaxIndexBytes(maxIndexBytes ?? undefined);
}

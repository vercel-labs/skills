import type { SkillsConfig } from '../api/types.ts';
import { setCommitPolicy } from '../security/commit-policy.ts';
import { setAuditPolicy } from '../security/audit-policy.ts';
import { setSubmodulesPolicy } from '../sources/git.ts';
import { parseWellKnownMaxIndexBytes, setWellKnownMaxIndexBytes } from '../sources/wellknown.ts';
import { setTelemetryEnabled } from '../utils/telemetry.ts';
import { loadConfigLayers, type LoadedConfigInternal } from './loader.ts';
import { normalizeAuditFields } from './schema.ts';

/** Load CLI YAML config (unless `--no-config`) and apply process-level defaults before CLI flag overrides. */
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
  const loaded = await loadConfigLayers({ cwd: options.cwd, disableFiles: noConfig });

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
    // Keep security audits enabled when config disables telemetry.
    setAuditPolicy({ enabled: true });
  } else {
    setAuditPolicy(undefined);
  }

  setSubmodulesPolicy(config.git?.submodules);
  setCommitPolicy(config.git);

  const maxIndexBytes = parseWellKnownMaxIndexBytes(config.wellKnown?.maxIndexSize);
  setWellKnownMaxIndexBytes(maxIndexBytes ?? undefined);
}

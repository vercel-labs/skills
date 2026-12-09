import type { SkillsConfig } from '../api/types.ts';
import { setAuditPolicy } from '../security/audit.ts';
import { setTelemetryEnabled } from '../utils/telemetry.ts';
import { loadConfigLayers, type LoadedConfigInternal } from './loader.ts';
import { normalizeAuditFields } from './schema.ts';

export async function loadCliConfig(
  args: readonly string[],
  o: { cwd?: string; noConfig?: boolean; noTelemetry?: boolean; auditOverride?: boolean } = {}
): Promise<LoadedConfigInternal> {
  const noCfg = o.noConfig || args.includes('--no-config');
  const loaded = await loadConfigLayers(
    noCfg ? { cwd: o.cwd, local: false, global: false, env: true } : { cwd: o.cwd }
  );
  applyRuntimeConfig(loaded.config, {
    noTelemetry: o.noTelemetry || args.includes('--no-telemetry'),
    auditOverride: o.auditOverride,
  });
  return loaded;
}
export function applyRuntimeConfig(
  cfg: SkillsConfig,
  ov: { noTelemetry?: boolean; auditOverride?: boolean } = {}
): void {
  setTelemetryEnabled(ov.noTelemetry ? false : cfg.telemetry);
  const { enabled, exclude } = normalizeAuditFields(cfg.audit);
  const ao = ov.auditOverride;
  if (ao === true) setAuditPolicy({ forceEnabled: true, enabled: true, exclude });
  else if (ao === false) setAuditPolicy({ enabled: false, exclude });
  else if (enabled !== undefined || exclude !== undefined)
    setAuditPolicy({ enabled: enabled ?? true, exclude });
  else setAuditPolicy(cfg.telemetry === false || ov.noTelemetry ? { enabled: true } : undefined);
}

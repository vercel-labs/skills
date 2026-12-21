export interface AuditPolicy {
  /** `undefined` falls back to telemetry setting. */
  enabled?: boolean;
  /** `--audit` override (runs even with `DISABLE_TELEMETRY`/`DO_NOT_TRACK`). */
  forceEnabled?: boolean;
  exclude?: readonly string[];
}

let auditPolicy: AuditPolicy | undefined;

export function getAuditPolicy(): AuditPolicy | undefined {
  return auditPolicy;
}

export function setAuditPolicy(policy: AuditPolicy | undefined): void {
  auditPolicy = policy;
}

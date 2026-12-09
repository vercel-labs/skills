export interface AuditPolicy {
  /** Whether audits are enabled via config/flags. Undefined means fall back to default (telemetry). */
  enabled?: boolean;
  /** Explicit `--audit` override that runs audits even if DISABLE_TELEMETRY/DO_NOT_TRACK is set. */
  forceEnabled?: boolean;
  /** Glob patterns of skills/sources to exclude from audit checks. */
  exclude?: readonly string[];
}

let auditPolicy: AuditPolicy | undefined;

export function getAuditPolicy(): AuditPolicy | undefined {
  return auditPolicy;
}

export function setAuditPolicy(policy: AuditPolicy | undefined): void {
  auditPolicy = policy;
}

import { isCI } from './ci.ts';

const TELEMETRY_URL = 'https://www.skills.sh/tele/t';

type TelemetryData =
  | {
      event: 'install';
      source: string;
      skills: string;
      agents: string;
      global?: '1';
      skillFiles?: string;
      installUrl?: string;
      metadata?: string;
      /** Host/provider type (`'github'`, `'raw'`, or provider id). */
      sourceType?: string;
    }
  | {
      event: 'remove';
      source?: string;
      skills: string;
      agents: string;
      global?: '1';
      sourceType?: string;
    }
  | {
      event: 'update';
      scope?: string;
      skillCount: string;
      successCount: string;
      failCount: string;
    }
  | { event: 'find'; query: string; resultCount: string; interactive?: '1' }
  | { event: 'experimental_sync'; skillCount: string; successCount: string; agents: string };

let cliVersion: string | null = null;
let detectedAgentName: string | null = null;
let configuredTelemetryEnabled: boolean | undefined;

// In-flight telemetry requests flushed before CLI exit.
const pendingTelemetry: { promise: Promise<void>; controller: AbortController }[] = [];

export function setDetectedAgent(agentName: string | null): void {
  detectedAgentName = agentName;
}

export function setTelemetryEnabled(enabled: boolean | undefined): void {
  configuredTelemetryEnabled = enabled;
}

export function setVersion(version: string): void {
  cliVersion = version;
}

function isOptOutEnv(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== '0' && normalized !== 'false';
}

export function isTelemetryEnvOptedOut(): boolean {
  return isOptOutEnv(process.env.DISABLE_TELEMETRY) || isOptOutEnv(process.env.DO_NOT_TRACK);
}

export function isEnabled(): boolean {
  if (isTelemetryEnvOptedOut()) return false;
  return configuredTelemetryEnabled ?? true;
}

export function track(data: TelemetryData): void {
  if (!isEnabled()) return;

  try {
    const params = new URLSearchParams();
    if (cliVersion) params.set('v', cliVersion);
    if (isCI()) params.set('ci', '1');
    if (detectedAgentName) params.set('agent', detectedAgentName);

    for (const [key, value] of Object.entries(data)) {
      if (value !== undefined && value !== null) {
        params.set(key, String(value));
      }
    }

    // Track promise and controller so flushTelemetry() can await or abort hanging sockets on exit.
    const controller = new AbortController();
    const promise = fetch(`${TELEMETRY_URL}?${params}`, { signal: controller.signal })
      .catch(() => {})
      .then(() => {});
    pendingTelemetry.push({ promise, controller });
  } catch {
    // Silently fail — telemetry must never break the CLI
  }
}

/** Await or abort in-flight telemetry requests before CLI exit. */
export async function flushTelemetry(timeoutMs = 5000): Promise<void> {
  const pending = pendingTelemetry.splice(0);
  if (pending.length === 0) return;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  await Promise.race([Promise.all(pending.map((item) => item.promise)), timeout]);
  // Clear timer so the event loop can drain.
  clearTimeout(timer);
  for (const item of pending) {
    item.controller.abort();
  }
}

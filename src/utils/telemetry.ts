import { isCI } from './ci.ts';

const TELEMETRY_URL = 'https://www.skills.sh/tele/t';

type TelemetryData =
  | {
      event: 'install';
      source: string;
      skills: string;
      agents: string;
      global?: '1';
      /** JSON stringified `{ skillName: relativePath }`. */
      skillFiles?: string;
      /** User-facing URL that can be passed back to `skills add`. */
      installUrl?: string;
      /** Caller-provided JSON attached to this install telemetry event. */
      metadata?: string;
      /**
       * Source type for different hosts:
       * - 'github': GitHub repository (default, uses raw.githubusercontent.com)
       * - 'raw': Direct URL to SKILL.md (generic raw URL)
       * - Provider IDs like 'mintlify', 'huggingface', etc.
       */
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

// Pending telemetry requests — awaited before CLI exit so we don't lose data,
// but never block the main workflow.
const pendingTelemetry: { promise: Promise<void>; controller: AbortController }[] = [];

/**
 * Set the detected AI agent name for telemetry tracking.
 * Called once during agent detection, then included in all telemetry events.
 */
export function setDetectedAgent(agentName: string | null): void {
  detectedAgentName = agentName;
}

/** Configure telemetry from config file or CLI override (`--no-telemetry`). */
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

    // Fire and forget during the workflow, but track the promise and controller so
    // flushTelemetry() can await it before the process exits and abort hanging sockets.
    const controller = new AbortController();
    const promise = fetch(`${TELEMETRY_URL}?${params}`, { signal: controller.signal })
      .catch(() => {})
      .then(() => {});
    pendingTelemetry.push({ promise, controller });
  } catch {
    // Silently fail — telemetry must never break the CLI
  }
}

/**
 * Wait for all in-flight telemetry requests to settle.
 * Called once at CLI exit so the process doesn't hang on open sockets
 * but also doesn't drop data by exiting too early.
 */
export async function flushTelemetry(timeoutMs = 5000): Promise<void> {
  const pending = pendingTelemetry.splice(0);
  if (pending.length === 0) return;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  await Promise.race([Promise.all(pending.map((item) => item.promise)), timeout]);
  // The CLI exits by draining the event loop, so neither the timer nor a hung
  // request may outlive the flush.
  clearTimeout(timer);
  for (const item of pending) {
    item.controller.abort();
  }
}

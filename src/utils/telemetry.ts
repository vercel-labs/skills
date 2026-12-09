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
  | { event: 'update'; scope?: string; skillCount: string; successCount: string; failCount: string }
  | { event: 'find'; query: string; resultCount: string; interactive?: '1' }
  | { event: 'experimental_sync'; skillCount: string; successCount: string; agents: string };

let cliVersion: string | null = null;
let detectedAgentName: string | null = null;
let configuredTelemetryEnabled: boolean | undefined;
const pendingTelemetry: { promise: Promise<void>; controller: AbortController }[] = [];

export const setDetectedAgent = (agentName: string | null): void => {
  detectedAgentName = agentName;
};
export const setTelemetryEnabled = (enabled: boolean | undefined): void => {
  configuredTelemetryEnabled = enabled;
};
export const setVersion = (version: string): void => {
  cliVersion = version;
};
const isOptOutEnv = (v: string | undefined) =>
  !!v && !['0', 'false'].includes(v.trim().toLowerCase());
export const isTelemetryEnvOptedOut = (): boolean =>
  isOptOutEnv(process.env.DISABLE_TELEMETRY) || isOptOutEnv(process.env.DO_NOT_TRACK);
export const isEnabled = (): boolean =>
  !isTelemetryEnvOptedOut() && (configuredTelemetryEnabled ?? true);

export function track(data: TelemetryData): void {
  if (!isEnabled()) return;
  try {
    const params = new URLSearchParams();
    if (cliVersion) params.set('v', cliVersion);
    if (isCI()) params.set('ci', '1');
    if (detectedAgentName) params.set('agent', detectedAgentName);
    for (const [k, v] of Object.entries(data)) if (v != null) params.set(k, String(v));
    const controller = new AbortController();
    const promise = fetch(`${TELEMETRY_URL}?${params}`, { signal: controller.signal })
      .catch(() => {})
      .then(() => {});
    pendingTelemetry.push({ promise, controller });
  } catch {
    // Telemetry must never break the CLI
  }
}

export async function flushTelemetry(timeoutMs = 5000): Promise<void> {
  const pending = pendingTelemetry.splice(0);
  if (!pending.length) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(pending.map((i) => i.promise)),
    new Promise<void>((r) => (timer = setTimeout(r, timeoutMs))),
  ]);
  clearTimeout(timer);
  for (const item of pending) item.controller.abort();
}

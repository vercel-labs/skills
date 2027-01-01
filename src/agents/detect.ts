import { determineAgent, type AgentResult } from '@vercel/detect-agent';
import { setDetectedAgent } from '../utils/telemetry.ts';
import type { AgentType } from '../types.ts';

let cachedResult: AgentResult | null = null;

/** Require stronger Cursor agent signals because CURSOR_TRACE_ID is also set in interactive terminals. */
function hasStrongCursorAgentSignal(): boolean {
  return (
    Boolean(process.env.CURSOR_AGENT?.trim()) ||
    process.env.CURSOR_EXTENSION_HOST_ROLE === 'agent-exec'
  );
}

function refineAgentResult(result: AgentResult): AgentResult {
  if (!result.isAgent || !result.agent) {
    return result;
  }

  if (result.agent.name === 'cursor' || result.agent.name === 'cursor-cli') {
    if (!hasStrongCursorAgentSignal()) {
      return { isAgent: false, agent: undefined };
    }

    if (result.agent.name === 'cursor') {
      return { isAgent: true, agent: { name: 'cursor-cli' } };
    }
  }

  return result;
}

const agentNameToType: Record<string, AgentType> = {
  cursor: 'cursor',
  'cursor-cli': 'cursor',
  claude: 'claude-code',
  'claude-code': 'claude-code',
  cowork: 'claude-code',
  devin: 'universal',
  replit: 'replit',
  gemini: 'gemini-cli',
  codex: 'codex',
  antigravity: 'antigravity',
  'augment-cli': 'augment',
  opencode: 'opencode',
  'github-copilot': 'github-copilot',
};

/** Detect host AI agent (cached; updates telemetry). */
export async function detectAgent(): Promise<AgentResult> {
  if (cachedResult) return cachedResult;
  cachedResult = refineAgentResult(await determineAgent());
  if (cachedResult.isAgent) {
    setDetectedAgent(cachedResult.agent.name);
  }
  return cachedResult;
}

export async function isRunningInAgent(): Promise<boolean> {
  return (await detectAgent()).isAgent;
}

/** Map a detected agent name to `AgentType`, stripping `_version` suffixes (e.g. `claude-code_2-1-326_agent`). */
export function getAgentType(agentName: string): AgentType | null {
  return agentNameToType[agentName] ?? agentNameToType[agentName.split('_')[0]!] ?? null;
}

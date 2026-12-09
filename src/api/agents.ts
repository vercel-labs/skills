import {
  agents as agentConfigs,
  detectInstalledAgents,
  isUniversalAgent,
} from '../agents/definitions.ts';
import type { AgentType } from '../types.ts';
import { isAgentAllowed, resolveConfig } from './config.ts';
import type { AgentInfo, BaseOptions, DetectAgentsResult } from './types.ts';

let cachedAgentInfos: readonly AgentInfo[] | undefined;

function toAgentInfo(id: AgentType): AgentInfo {
  const agent = agentConfigs[id];
  return Object.freeze({
    id,
    name: agent.displayName,
    projectSkillsDir: agent.skillsDir,
    globalSkillsDir: agent.globalSkillsDir ?? null,
    universal: isUniversalAgent(id),
  });
}

export function getSupportedAgents(): readonly AgentInfo[] {
  return (cachedAgentInfos ??= Object.freeze(
    (Object.keys(agentConfigs) as AgentType[]).map(toAgentInfo)
  ));
}

export async function detectAgents(options: BaseOptions = {}): Promise<DetectAgentsResult> {
  const config = resolveConfig(options);
  options.signal?.throwIfAborted();
  const detected = await detectInstalledAgents(config.cwd);
  options.signal?.throwIfAborted();
  return {
    agents: detected.filter((id) => isAgentAllowed(id, config.agents)).map(toAgentInfo),
  };
}

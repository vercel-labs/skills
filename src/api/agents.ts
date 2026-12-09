import {
  agents as agentConfigs,
  detectInstalledAgents,
  isUniversalAgent,
} from '../agents/definitions.ts';
import type { AgentType } from '../types.ts';
import { isAgentAllowed, resolveConfig } from './config.ts';
import type { AgentInfo, BaseOptions, DetectAgentsResult } from './types.ts';

let agentInfos: readonly AgentInfo[] | undefined;
const toInfo = (id: AgentType): AgentInfo =>
  Object.freeze({
    id,
    name: agentConfigs[id].displayName,
    projectSkillsDir: agentConfigs[id].skillsDir,
    globalSkillsDir: agentConfigs[id].globalSkillsDir ?? null,
    universal: isUniversalAgent(id),
  });
export function getSupportedAgents(): readonly AgentInfo[] {
  return (agentInfos ??= Object.freeze((Object.keys(agentConfigs) as AgentType[]).map(toInfo)));
}
export async function detectAgents(options: BaseOptions = {}): Promise<DetectAgentsResult> {
  const cfg = resolveConfig(options);
  options.signal?.throwIfAborted();
  const detected = await detectInstalledAgents(cfg.cwd);
  options.signal?.throwIfAborted();
  return { agents: detected.filter((id) => isAgentAllowed(id, cfg.agents)).map(toInfo) };
}

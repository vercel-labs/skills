import {
  agents as agentConfigs,
  detectInstalledAgents,
  getAgentIds,
  getAgentSkillsDirMap,
  isUniversalAgent,
} from '../agents/definitions.ts';
import type { AgentType } from '../types.ts';
import { isAgentAllowed, resolveConfig } from './config.ts';
import type { AgentInfo, BaseOptions, DetectAgentsResult } from './types.ts';

let cachedAgentInfos: readonly AgentInfo[] | undefined;

function toAgentInfo(id: AgentType, globalDirs?: ReadonlyMap<AgentType, string>): AgentInfo {
  const agent = agentConfigs[id];
  return Object.freeze({
    id,
    name: agent.displayName,
    projectSkillsDir: agent.skillsDir,
    globalSkillsDir: (globalDirs ? globalDirs.get(id) : agent.globalSkillsDir) ?? null,
    universal: isUniversalAgent(id),
  });
}

export function getSupportedAgents(): readonly AgentInfo[] {
  if (!cachedAgentInfos) {
    const globalDirs = getAgentSkillsDirMap(true);
    cachedAgentInfos = Object.freeze(getAgentIds().map((id) => toAgentInfo(id, globalDirs)));
  }
  return cachedAgentInfos;
}

export async function detectAgents(options: BaseOptions = {}): Promise<DetectAgentsResult> {
  const config = resolveConfig(options);
  options.signal?.throwIfAborted();
  const detected = await detectInstalledAgents(config.cwd);
  options.signal?.throwIfAborted();
  const allowed = detected.filter((id) => isAgentAllowed(id, config.agents));
  const globalDirs = allowed.length > 1 ? getAgentSkillsDirMap(true) : undefined;
  return Object.freeze({
    agents: Object.freeze(allowed.map((id) => toAgentInfo(id, globalDirs))),
  });
}

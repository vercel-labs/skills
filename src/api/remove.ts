import { agents as agentConfigs } from '../agents/definitions.ts';
import { checkInstallNames } from '../agents/installer.ts';
import {
  checkOtherScopeNames,
  findGloballyTrackedSkills,
  findUntrackedSkills,
  removeInstalledSkills,
  resolveSkillsToRemove,
  scanInstalledSkillNames,
  trackRemovals,
} from '../commands/remove.ts';
import { diagnostics, warn, withWarnings } from '../diagnostics.ts';
import { readSkillLock } from '../lock/global.ts';
import { readLocalLock } from '../lock/local.ts';
import { withGitHubRepoInfoCache } from '../sources/parser.ts';
import type { AgentType } from '../types.ts';
import { flushTelemetry, setVersion } from '../utils/telemetry.ts';
import { assertKnownAgents, isAgentAllowed, resolveConfig } from './config.ts';
import type { DiagnosticCode, RemoveFailure, RemoveOptions, RemoveResult } from './types.ts';
import { version } from './version.ts';

export function removeSkills(
  names: readonly string[],
  options: RemoveOptions = {}
): Promise<RemoveResult> {
  return withWarnings(options.onWarning, () => withGitHubRepoInfoCache(run));

  async function run(): Promise<RemoveResult> {
    const config = resolveConfig(options);
    if (!Array.isArray(names) || names.some((name) => typeof name !== 'string' || !name)) {
      throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
        option: 'names',
        expected: 'an array of non-empty strings',
      });
    }

    assertKnownAgents(options.agents);
    const disallowed = options.agents?.filter((agent) => !isAgentAllowed(agent, config.agents));
    if (disallowed?.length) {
      throw diagnostics.SKILLS_AGENT_NOT_ALLOWED({ agents: disallowed });
    }

    const targetAgents = ((options.agents ?? Object.keys(agentConfigs)) as AgentType[]).filter(
      (agent) => isAgentAllowed(agent, config.agents)
    );
    if (targetAgents.length === 0) {
      throw diagnostics.SKILLS_NO_TARGET_AGENTS();
    }
    options.signal?.throwIfAborted();

    const isGlobal = config.scope === 'global';
    const { cwd } = config;
    const installed = await scanInstalledSkillNames(isGlobal, cwd);
    const lockEntries = (isGlobal ? await readSkillLock() : await readLocalLock(cwd)).skills;
    const lockKeys = Object.keys(lockEntries);
    const sourceByKey = Object.fromEntries(lockKeys.map((key) => [key, lockEntries[key]?.source]));
    const resolveTargets = (requested: string[]) =>
      resolveSkillsToRemove(requested, installed, lockKeys, sourceByKey);

    const removeAll = names.includes('*');
    const notFound = removeAll ? [] : names.filter((name) => resolveTargets([name]).length === 0);
    let selected = removeAll ? resolveTargets(lockKeys) : resolveTargets([...names]);

    checkInstallNames(selected, lockKeys);
    await checkOtherScopeNames(selected, { global: isGlobal, cwd });

    if (removeAll) {
      const untracked = findUntrackedSkills(installed, lockKeys);
      if (untracked.length > 0) {
        warn(diagnostics.SKILLS_REMOVE_UNTRACKED_SKIPPED({ skills: untracked }));
      }
    }

    const failed: RemoveFailure[] = [];
    const recordFailure = (skill: string, diag: { code: DiagnosticCode; message: string }) => {
      failed.push({ skill, code: diag.code, message: diag.message });
    };

    if (!isGlobal) {
      const globallyTracked = new Set(await findGloballyTrackedSkills(selected, cwd));
      for (const skill of globallyTracked) {
        recordFailure(skill, diagnostics.SKILLS_REMOVE_GLOBALLY_TRACKED({ skills: [skill] }));
      }
      selected = selected.filter((skill) => !globallyTracked.has(skill));
    }
    options.signal?.throwIfAborted();

    const results = await removeInstalledSkills(selected, {
      global: isGlobal,
      cwd,
      targetAgents,
      lockfile: config.lockfile,
    });
    for (const result of results) {
      if (!result.success) {
        recordFailure(
          result.skill,
          diagnostics.SKILLS_REMOVE_FAILED({
            skill: result.skill,
            detail: result.error ?? 'unknown error',
          })
        );
      }
    }

    if (config.telemetry) {
      setVersion(version);
      await trackRemovals(results, targetAgents, isGlobal);
      await flushTelemetry(3000);
    }

    return Object.freeze({
      removed: Object.freeze(
        results.filter((result) => result.success).map((result) => result.skill)
      ),
      notFound: Object.freeze(notFound),
      failed: Object.freeze(failed),
    });
  }
}

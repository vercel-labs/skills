import { agents as agentConfigs } from '../agents/definitions.ts';
import * as rm from '../commands/remove.ts';
import { diagnostics as d, warn, withWarnings } from '../diagnostics.ts';
import { readSkillLock } from '../lock/global.ts';
import { readLocalLock } from '../lock/local.ts';
import type { AgentType } from '../types.ts';
import { flushTelemetry, setVersion } from '../utils/telemetry.ts';
import { assertKnownAgents, isAgentAllowed, resolveConfig } from './config.ts';
import type * as T from './types.ts';
import { version } from './version.ts';

export function removeSkills(
  names: readonly string[],
  options: T.RemoveOptions = {}
): Promise<T.RemoveResult> {
  return withWarnings(options.onWarning, async () => {
    const cfg = resolveConfig(options);
    if (!Array.isArray(names) || names.some((n) => typeof n !== 'string' || !n))
      throw d.SKILLS_INVALID_OPTION_VALUE({
        option: 'names',
        expected: 'an array of non-empty strings',
      });
    assertKnownAgents(options.agents);
    const disallowed = options.agents?.filter((a) => !isAgentAllowed(a, cfg.agents));
    if (disallowed?.length) throw d.SKILLS_AGENT_NOT_ALLOWED({ agents: disallowed });
    const targetAgents = ((options.agents ?? Object.keys(agentConfigs)) as AgentType[]).filter(
      (a) => isAgentAllowed(a, cfg.agents)
    );
    if (!targetAgents.length) throw d.SKILLS_NO_TARGET_AGENTS();
    options.signal?.throwIfAborted();

    const global = cfg.scope === 'global';
    const { cwd } = cfg;
    const installed = await rm.scanInstalledSkillNames(global, cwd);
    const lockEntries = (global ? await readSkillLock() : await readLocalLock(cwd)).skills;
    const lockKeys = Object.keys(lockEntries);
    const srcByKey = Object.fromEntries(lockKeys.map((k) => [k, lockEntries[k]?.source]));
    const res = (req: string[]) => rm.resolveSkillsToRemove(req, installed, lockKeys, srcByKey);
    const all = names.includes('*');
    const notFound = all ? [] : names.filter((n) => !res([n]).length);
    let selected = all ? res(lockKeys) : res([...names]);
    if (all) {
      const untracked = rm.findUntrackedSkills(installed, lockKeys);
      if (untracked.length) warn(d.SKILLS_REMOVE_UNTRACKED_SKIPPED({ skills: untracked }));
    }
    const failed: T.RemoveFailure[] = [];
    const pushFail = (
      skill: string,
      { code, message }: { code: T.DiagnosticCode; message: string }
    ) => failed.push({ skill, code, message });
    if (!global) {
      const tracked = new Set(await rm.findGloballyTrackedSkills(selected, cwd));
      tracked.forEach((s) => pushFail(s, d.SKILLS_REMOVE_GLOBALLY_TRACKED({ skills: [s] })));
      selected = selected.filter((s) => !tracked.has(s));
    }
    options.signal?.throwIfAborted();
    const results = await rm.removeInstalledSkills(selected, {
      global,
      cwd,
      targetAgents,
      lockfile: cfg.lockfile,
    });
    results.forEach(
      (r) =>
        !r.success &&
        pushFail(
          r.skill,
          d.SKILLS_REMOVE_FAILED({ skill: r.skill, detail: r.error ?? 'unknown error' })
        )
    );
    if (cfg.telemetry) {
      setVersion(version);
      await rm.trackRemovals(results, targetAgents, global);
      await flushTelemetry(3000);
    }
    const f = Object.freeze;
    return f({
      removed: f(results.filter((r) => r.success).map((r) => r.skill)),
      notFound: f(notFound),
      failed: f(failed),
    });
  });
}

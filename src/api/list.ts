import { join, resolve } from 'path';
import { getCanonicalSkillsDir, listInstalledSkills } from '../agents/installer.ts';
import { diagnostics, withWarnings } from '../diagnostics.ts';
import { getSkillLockPath, readSkillLock } from '../lock/global.ts';
import { getLocalLockPath, readLocalLock } from '../lock/local.ts';
import { getSkillListState, type ListLockEntry } from '../skills/list-state.ts';
import { sanitizeName } from '../skills/sanitize.ts';
import { assertKnownAgents, resolveConfig } from './config.ts';
import type { InstalledSkillInfo, ListOptions, ListResult, Scope, SourceType } from './types.ts';

function buildLockInfo(
  entry?: ListLockEntry
): Pick<InstalledSkillInfo, 'source' | 'renamedFrom' | 'lock'> {
  if (!entry) return {};
  return {
    source: entry.source,
    ...(entry.skillName && { renamedFrom: entry.skillName }),
    lock: Object.freeze({
      sourceType: entry.sourceType as SourceType,
      ...(typeof entry.ref === 'string' && { ref: entry.ref }),
      ...(typeof entry.commit === 'string' && { commit: entry.commit }),
    }),
  };
}

export function listSkills(options: ListOptions = {}): Promise<ListResult> {
  return withWarnings(options.onWarning, async () => {
    const { cwd } = resolveConfig({ cwd: options.cwd, config: options.config });
    const scope = options.scope ?? options.config?.scope ?? 'all';
    if (scope !== 'all' && scope !== 'project' && scope !== 'global') {
      throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
        option: 'scope',
        expected: "'project', 'global' or 'all'",
      });
    }
    assertKnownAgents(options.agents);
    options.signal?.throwIfAborted();

    const found = await listInstalledSkills({
      cwd,
      ...(scope !== 'all' && { global: scope === 'global' }),
      ...(options.agents && { agentFilter: [...options.agents] }),
      includeDetails: true,
    });
    options.signal?.throwIfAborted();

    const skills: InstalledSkillInfo[] = [];
    const scopes: Scope[] = scope === 'all' ? ['project', 'global'] : [scope];

    for (const currentScope of scopes) {
      const isGlobal = currentScope === 'global';
      const installed = found.filter((skill) => skill.scope === currentScope);
      const locked = await (isGlobal ? readSkillLock() : readLocalLock(cwd)).then(
        (lock) => lock.skills as Record<string, ListLockEntry>,
        () => ({}) as Record<string, ListLockEntry>
      );
      const { getLockEntry, missing, statusOf } = await getSkillListState(
        installed,
        locked,
        cwd,
        options.agents !== undefined
      );
      options.signal?.throwIfAborted();

      for (const skill of installed) {
        skills.push(
          Object.freeze({
            name: skill.name,
            description: skill.description,
            scope: skill.scope,
            path: skill.canonicalPath || skill.path,
            agents: Object.freeze([...skill.agents]),
            status: statusOf(skill),
            targets: Object.freeze(
              (skill.targets ?? []).map((target) =>
                Object.freeze({ skill: skill.name, scope: skill.scope, ...target })
              )
            ),
            ...(skill.metadata && { metadata: Object.freeze({ ...skill.metadata }) }),
            ...buildLockInfo(getLockEntry(skill.name)),
          })
        );
      }

      for (const [name, entry] of missing) {
        skills.push(
          Object.freeze({
            name,
            description: '',
            scope: currentScope,
            path: join(getCanonicalSkillsDir(isGlobal, cwd), sanitizeName(name)),
            agents: Object.freeze([]),
            status: 'missing' as const,
            targets: Object.freeze([]),
            ...buildLockInfo(entry),
          })
        );
      }
    }

    return Object.freeze({
      skills: Object.freeze(skills),
      lockFiles: Object.freeze({
        project: resolve(getLocalLockPath(cwd)),
        global: resolve(getSkillLockPath()),
      }),
    });
  });
}

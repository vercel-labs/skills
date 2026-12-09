import { join, resolve } from 'path';
import { getCanonicalSkillsDir, listInstalledSkills } from '../agents/installer.ts';
import { diagnostics as d, withWarnings } from '../diagnostics.ts';
import { getSkillLockPath, readSkillLock } from '../lock/global.ts';
import { getLocalLockPath, readLocalLock } from '../lock/local.ts';
import { getSkillListState, type ListLockEntry } from '../skills/list-state.ts';
import { sanitizeName } from '../skills/sanitize.ts';
import { assertKnownAgents, resolveConfig } from './config.ts';
import type * as T from './types.ts';

const f = Object.freeze;
const lockInfo = (
  e?: ListLockEntry
): Pick<T.InstalledSkillInfo, 'source' | 'renamedFrom' | 'lock'> =>
  !e
    ? {}
    : {
        source: e.source,
        ...(e.skillName && { renamedFrom: e.skillName }),
        lock: f({
          sourceType: e.sourceType as T.SourceType,
          ...(typeof e.ref === 'string' && { ref: e.ref }),
          ...(typeof e.commit === 'string' && { commit: e.commit }),
        }),
      };

export function listSkills(options: T.ListOptions = {}): Promise<T.ListResult> {
  return withWarnings(options.onWarning, async () => {
    const { cwd } = resolveConfig({ cwd: options.cwd, config: options.config });
    const scope = options.scope ?? 'all';
    if (scope !== 'all' && scope !== 'project' && scope !== 'global')
      throw d.SKILLS_INVALID_OPTION_VALUE({
        option: 'scope',
        expected: "'project', 'global' or 'all'",
      });
    assertKnownAgents(options.agents);
    options.signal?.throwIfAborted();
    const found = await listInstalledSkills({
      cwd,
      ...(scope !== 'all' && { global: scope === 'global' }),
      ...(options.agents && { agentFilter: [...options.agents] }),
      includeDetails: true,
    });
    options.signal?.throwIfAborted();
    const skills: T.InstalledSkillInfo[] = [];
    for (const cur of (scope === 'all' ? ['project', 'global'] : [scope]) as T.Scope[]) {
      const global = cur === 'global';
      const installed = found.filter((s) => s.scope === cur);
      const locked = await (global ? readSkillLock() : readLocalLock(cwd)).then(
        (l) => l.skills as Record<string, ListLockEntry>,
        () => ({}) as Record<string, ListLockEntry>
      );
      const { getLockEntry, missing, statusOf } = await getSkillListState(
        installed,
        locked,
        cwd,
        options.agents !== undefined
      );
      options.signal?.throwIfAborted();
      skills.push(
        ...installed.map((s) =>
          f({
            name: s.name,
            description: s.description,
            scope: s.scope,
            path: s.canonicalPath || s.path,
            agents: f([...s.agents]),
            status: statusOf(s),
            targets: f((s.targets ?? []).map((t) => f({ skill: s.name, scope: s.scope, ...t }))),
            ...(s.metadata && { metadata: f({ ...s.metadata }) }),
            ...lockInfo(getLockEntry(s.name)),
          })
        ),
        ...missing.map(([name, entry]) =>
          f({
            name,
            description: '',
            scope: cur,
            path: join(getCanonicalSkillsDir(global, cwd), sanitizeName(name)),
            agents: f([]),
            status: 'missing' as const,
            targets: f([]),
            ...lockInfo(entry),
          })
        )
      );
    }
    return f({
      skills: f(skills),
      lockFiles: f({
        project: resolve(getLocalLockPath(cwd)),
        global: resolve(getSkillLockPath()),
      }),
    });
  });
}

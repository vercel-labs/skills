import { join, resolve } from 'path';
import { getCanonicalSkillsDir, listInstalledSkills } from '../agents/installer.ts';
import { getLocalLockPath, readLocalLock } from '../lock/local.ts';
import { getSkillLockPath, readSkillLock } from '../lock/global.ts';
import { getSkillListState, type ListLockEntry } from '../skills/list-state.ts';
import { sanitizeName } from '../skills/sanitize.ts';
import { assertKnownAgents, resolveConfig } from './config.ts';
import { diagnostics, withWarnings } from '../diagnostics.ts';
import type { InstalledSkillInfo, ListOptions, ListResult, Scope, SourceType } from './types.ts';

/** Skills installed in the project (`cwd`), globally, or both. */
export function listSkills(options: ListOptions = {}): Promise<ListResult> {
  return withWarnings(options.onWarning, () => list(options));
}

async function list(options: ListOptions): Promise<ListResult> {
  const { cwd } = resolveConfig({ cwd: options.cwd, config: options.config });
  const scope = options.scope ?? 'all';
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

  const scopes: Scope[] = scope === 'all' ? ['project', 'global'] : [scope];
  const skills: InstalledSkillInfo[] = [];
  for (const currentScope of scopes) {
    const global = currentScope === 'global';
    const installed = found.filter((skill) => skill.scope === currentScope);
    const locked = await lockedSkills(global ? readSkillLock : () => readLocalLock(cwd));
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
          ...lockInfo(getLockEntry(skill.name)),
        })
      );
    }

    for (const [name, entry] of missing) {
      skills.push(
        Object.freeze({
          name,
          description: '',
          scope: currentScope,
          path: join(getCanonicalSkillsDir(global, cwd), sanitizeName(name)),
          agents: Object.freeze([]),
          status: 'missing',
          targets: Object.freeze([]),
          ...lockInfo(entry),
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
}

function lockInfo(
  entry: ListLockEntry | undefined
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

/** Lock entry per skill name from a lock file; an unreadable lock yields none. */
async function lockedSkills(
  read: () => Promise<{ skills: Record<string, ListLockEntry> }>
): Promise<Record<string, ListLockEntry>> {
  try {
    return (await read()).skills;
  } catch {
    return {};
  }
}

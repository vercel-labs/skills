import { lstat, readdir } from 'fs/promises';
import { join, posix } from 'path';
import type { Diagnostic } from 'nostics';
import { agents as agentConfigs } from '../agents/definitions.ts';
import { sanitizeName } from '../agents/installer.ts';
import * as pipe from '../commands/add/pipeline.ts';
import { defaultInstallMode, nonInteractiveTargetAgents } from '../commands/add/targets.ts';
import { diagnostics as d, withWarnings, type DiagnosticCode } from '../diagnostics.ts';
import { readLocalLock } from '../lock/local.ts';
import { filterSkills, getSkillDisplayName as disp } from '../skills/discovery.ts';
import type { AgentType, Skill } from '../types.ts';
import { addPathsToGitignore, collectInstalledPathsForGitignore } from '../utils/gitignore.ts';
import { flushTelemetry, setVersion } from '../utils/telemetry.ts';
import { assertKnownAgents, isAgentAllowed, resolveConfig } from './config.ts';
import { getFetchedSource, openSource } from './resolve.ts';
import type * as T from './types.ts';
import { version } from './version.ts';

const f = Object.freeze;
const badOpt = (option: string, expected: string) =>
  d.SKILLS_INVALID_OPTION_VALUE({ option, expected });
const mkFail = (
  skill: string,
  agent: string,
  { code, message }: Diagnostic<unknown, DiagnosticCode>
): T.InstallFailure => f({ skill, agent, code, message });

export async function installSkills(
  source: string | T.SkillSource,
  options: T.InstallOptions = {}
): Promise<T.InstallResult> {
  const cfg = resolveConfig(options);
  const checkArr = (xs: readonly string[] | undefined, opt: string) => {
    if (xs !== undefined && (!Array.isArray(xs) || xs.some((n) => typeof n !== 'string' || !n)))
      throw badOpt(opt, 'an array of non-empty strings');
    return xs;
  };
  const req = checkArr(options.skills, 'skills');
  assertKnownAgents(checkArr(options.agents, 'agents'));
  if (options.rename !== undefined) {
    if (
      typeof options.rename !== 'object' ||
      options.rename === null ||
      Array.isArray(options.rename)
    )
      throw badOpt('rename', 'an object mapping skill names to new names');
    for (const [from, to] of Object.entries(options.rename)) {
      const opt = `rename[${JSON.stringify(from)}]`;
      const err = typeof to === 'string' ? pipe.validateRename(to, opt) : badOpt(opt, 'a string');
      if (err) throw err;
    }
  }
  if (typeof source !== 'string' && options.ref !== undefined)
    throw badOpt('ref', 'used with a source string; pass it to resolveSource() instead');

  return withWarnings(options.onWarning, async () => {
    if (cfg.scope === 'project' && cfg.lockfile) await readLocalLock(cfg.cwd);
    options.signal?.throwIfAborted();
    const owned = typeof source === 'string';
    const handle = owned ? await openSource(source, cfg, req ?? [], options) : source;
    try {
      const fetched = getFetchedSource(handle);
      const avail = fetched.resolved!.skills;
      const names = req ?? (fetched.parsed.skillFilter ? [fetched.parsed.skillFilter] : undefined);
      let selected = avail;
      if (names?.length && !names.includes('*')) {
        const ambig = names.find((n) => filterSkills(avail, [n]).length > 1);
        if (ambig !== undefined) throw d.SKILLS_AMBIGUOUS_SKILL_SELECTOR({ selector: ambig });
        const missing = names.filter((n) => !filterSkills(avail, [n]).length);
        if (missing.length)
          throw d.SKILLS_NO_MATCHING_SKILLS({ requested: missing, available: avail.map(disp) });
        selected = filterSkills(avail, [...names]);
      }
      let skills = selected;
      if (options.rename) {
        const map = new Map<Skill, string>();
        for (const [from, to] of Object.entries(options.rename)) {
          const m = filterSkills(selected, [from]);
          if (!m.length)
            throw d.SKILLS_NO_MATCHING_SKILLS({ requested: [from], available: selected.map(disp) });
          if (m.length > 1) throw d.SKILLS_AMBIGUOUS_SKILL_SELECTOR({ selector: from });
          map.set(m[0]!, to);
        }
        skills = selected.map((s) => (map.has(s) ? pipe.renameSkill(s, map.get(s)!) : s));
        const claimed = new Map<string, boolean>();
        for (const s of skills) {
          const key = sanitizeName(disp(s));
          const isRen = s.renamedFrom !== undefined;
          if (claimed.has(key) && (isRen || claimed.get(key)))
            throw badOpt(
              'rename',
              `a map to distinct names, but two skills would be installed as ${key}`
            );
          claimed.set(key, isRen || (claimed.get(key) ?? false));
        }
      }
      if (cfg.duplicates === 'error') {
        const sNames = new Set(selected.map(disp));
        const dupes = handle.skills.filter((i) => sNames.has(i.name) && i.duplicates);
        if (dupes.length)
          throw d.SKILLS_DUPLICATE_SKILL_NAME({
            skills: dupes.map((i) => `${i.name}: ${[i.path ?? '?', ...i.duplicates!].join(', ')}`),
          });
      }
      if (cfg.symlinks === 'reject') {
        const found: string[] = [];
        for (const s of skills)
          for (const l of await findSymlinks(fetched, s)) found.push(`${disp(s)}: ${l}`);
        if (found.length) throw d.SKILLS_SKILL_CONTAINS_SYMLINKS({ links: found });
      }
      const named = (options.agents ?? cfg.agents.default) as readonly AgentType[] | undefined;
      const global = cfg.scope === 'global';
      const cands = named
        ? [...new Set(named)]
        : await nonInteractiveTargetAgents(cfg.cwd, { preferEve: !global });
      const targets: AgentType[] = [];
      const failT: T.InstallFailure[] = [];
      const fail = (a: AgentType, diag: Diagnostic<unknown, DiagnosticCode>) =>
        named && skills.forEach((s) => failT.push(mkFail(disp(s), a, diag)));
      for (const a of cands) {
        if (!isAgentAllowed(a, cfg.agents)) fail(a, d.SKILLS_AGENT_NOT_ALLOWED({ agents: [a] }));
        else if (global && agentConfigs[a].globalSkillsDir === undefined)
          fail(a, d.SKILLS_GLOBAL_INSTALL_UNSUPPORTED({ agent: agentConfigs[a].displayName }));
        else targets.push(a);
      }
      if (!targets.length) throw d.SKILLS_NO_TARGET_AGENTS();
      options.signal?.throwIfAborted();

      const explicit = new Set<AgentType>(
        (options.agents ?? cfg.agents.default ?? []) as AgentType[]
      );
      const tList = targets.map((agent) => ({ agent }));
      options.onProgress?.({
        type: 'install:start',
        skills: skills.length,
        agents: targets.length,
      });
      const results = await pipe.installToTargets(fetched.resolved!, skills, {
        global,
        cwd: cfg.cwd,
        targets: tList,
        mode: cfg.mode === 'auto' ? defaultInstallMode(tList, global) : cfg.mode,
        createMissingAgentRoot: (a) => explicit.has(a),
      });
      const instT: T.InstalledSkillTarget[] = [];
      const skipT: T.SkippedSkillTarget[] = [];
      for (const r of results) {
        if (!r.success)
          failT.push(
            mkFail(
              r.skill,
              r.agentType,
              d.SKILLS_INSTALL_FAILED({
                skill: r.skill,
                agent: r.agentType,
                detail: r.error ?? 'unknown error',
              })
            )
          );
        else if (r.skipReason === 'missing-agent-project-directory')
          skipT.push({ skill: r.skill, agent: r.agentType, reason: 'missing-agent-directory' });
        else
          instT.push(
            f({
              skill: r.skill,
              agent: r.agentType,
              scope: cfg.scope,
              mode: r.mode === 'copy' || r.symlinkFailed ? 'copy' : 'symlink',
              path: r.path,
              ...(r.canonicalPath && { canonicalPath: r.canonicalPath }),
            })
          );
      }
      const result: T.InstallResult = f({
        source: handle.source,
        installed: f(instT),
        skipped: f(skipT),
        failed: f(failT),
      });
      options.onProgress?.({
        type: 'install:done',
        installed: result.installed.length,
        failed: result.failed.length,
      });

      const installed = await pipe.collectInstalled(skills, results);
      const instSkills = installed.map(({ skill }) => skill);
      if (cfg.lockfile && installed.length) {
        const modeOpt = cfg.mode === 'copy' ? { installMode: 'copy' as const } : {};
        try {
          if (!global)
            await pipe.recordProjectLock(fetched, installed, undefined, {
              cwd: cfg.cwd,
              ...modeOpt,
            });
          else if (instSkills.some((s) => 'wellKnown' in s))
            await pipe.recordGlobalWellKnownLock(fetched.parsed.url, installed);
          else
            await pipe.recordGlobalLock(fetched, instSkills, {
              ...modeOpt,
              onWriteFailure: (_s, e) => {
                throw e;
              },
            });
        } catch (err) {
          throw d.SKILLS_LOCK_WRITE_FAILED({
            detail: err instanceof Error ? err.message : String(err),
            cause: err,
          });
        }
      }
      if (!global && cfg.gitignore === 'always' && installed.length) {
        const written = results
          .filter((r) => r.success)
          .flatMap((r) => (r.skipped ? [r.canonicalPath] : [r.canonicalPath, r.path]))
          .filter((p): p is string => Boolean(p));
        await collectInstalledPathsForGitignore(cfg.cwd, written)
          .then((paths) =>
            paths.length ? addPathsToGitignore({ cwd: cfg.cwd, paths }) : undefined
          )
          .catch(() => {});
      }
      if (cfg.telemetry && installed.length) {
        setVersion(version);
        await pipe.trackSourceInstall(fetched, instSkills, {
          agents: targets,
          global,
          ...(options.metadata && { metadata: JSON.stringify(options.metadata) }),
        });
        await flushTelemetry(3000);
      }
      return result;
    } finally {
      if (owned) await handle.dispose();
    }
  });
}

const findSymlinks = async (fetched: pipe.FetchedSource, skill: Skill): Promise<string[]> => {
  if ('repoPath' in skill && typeof skill.repoPath === 'string') {
    const dir = posix.dirname(skill.repoPath);
    const pfx = dir === '.' ? '' : `${dir}/`;
    return (fetched.resolved?.blobResult?.tree.tree ?? [])
      .filter((e) => e.mode === '120000' && e.path.startsWith(pfx))
      .map((e) => e.path.slice(pfx.length));
  }
  if (!skill.path) return [];
  if ((await lstat(skill.path)).isSymbolicLink()) return ['.'];
  const links: string[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) links.push(r);
      else if (e.isDirectory() && e.name !== '.git') await walk(join(dir, e.name), r);
    }
  };
  await walk(skill.path, '');
  return links;
};

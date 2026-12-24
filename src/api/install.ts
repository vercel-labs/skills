import { lstat, readdir } from 'fs/promises';
import { join, posix } from 'path';
import type { Diagnostic } from 'nostics';
import { agents as agentConfigs, supportsGlobalInstall } from '../agents/definitions.ts';
import { getSkillInstallUnit, sanitizeName } from '../agents/installer.ts';
import {
  checkInstallNames,
  collectInstalled,
  installToTargets,
  lockedSkillNames,
  recordGlobalLock,
  recordGlobalWellKnownLock,
  recordProjectLock,
  renameSkill,
  trackSourceInstall,
  validateRename,
  type FetchedSource,
} from '../commands/add/pipeline.ts';
import { defaultInstallMode, nonInteractiveTargetAgents } from '../commands/add/targets.ts';
import { diagnostics, withWarnings, type DiagnosticCode } from '../diagnostics.ts';
import { filterSkills, getSkillDisplayName, matchSkillExclusions } from '../skills/discovery.ts';
import { withGitHubRepoInfoCache } from '../sources/parser.ts';
import type { AgentType, Skill } from '../types.ts';
import { addPathsToGitignore, collectInstalledPathsForGitignore } from '../utils/gitignore.ts';
import { flushTelemetry, setVersion } from '../utils/telemetry.ts';
import { assertKnownAgents, isAgentAllowed, resolveConfig } from './config.ts';
import { checkCommitPolicy, commitPolicy } from '../security/commit-policy.ts';
import { acquireFetchedSource, GIT_SOURCE_TYPES, openSource } from './resolve.ts';
import type {
  InstallFailure,
  InstalledSkillTarget,
  InstallOptions,
  InstallResult,
  SkillSource,
  SkippedSkillTarget,
} from './types.ts';
import { version } from './version.ts';

function invalidOptionError(option: string, expected: string) {
  return diagnostics.SKILLS_INVALID_OPTION_VALUE({ option, expected });
}

function makeInstallFailure(
  skill: string,
  agent: string,
  diag: Diagnostic<unknown, DiagnosticCode>
): InstallFailure {
  return Object.freeze({ skill, agent, code: diag.code, message: diag.message });
}

function validateNonEmptyStringArray(
  values: readonly string[] | undefined,
  option: string
): readonly string[] | undefined {
  if (
    values !== undefined &&
    (!Array.isArray(values) || values.some((item) => typeof item !== 'string' || !item))
  ) {
    throw invalidOptionError(option, 'an array of non-empty strings');
  }
  return values;
}

export async function installSkills(
  source: string | SkillSource,
  options: InstallOptions = {}
): Promise<InstallResult> {
  const config = resolveConfig(options);
  const requestedSkills = validateNonEmptyStringArray(options.skills, 'skills');
  assertKnownAgents(validateNonEmptyStringArray(options.agents, 'agents'));

  if (options.rename !== undefined) {
    if (
      typeof options.rename !== 'object' ||
      options.rename === null ||
      Array.isArray(options.rename)
    ) {
      throw invalidOptionError('rename', 'an object mapping skill names to new names');
    }
    for (const [fromName, toName] of Object.entries(options.rename)) {
      const optionName = `rename[${JSON.stringify(fromName)}]`;
      const error =
        typeof toName === 'string'
          ? validateRename(toName, optionName)
          : invalidOptionError(optionName, 'a string');
      if (error) throw error;
    }
  }

  if (typeof source !== 'string' && options.ref !== undefined) {
    throw invalidOptionError(
      'ref',
      'used with a source string; pass it to resolveSource() instead'
    );
  }

  return withWarnings(options.onWarning, () => withGitHubRepoInfoCache(run));

  async function run(): Promise<InstallResult> {
    const isGlobal = config.scope === 'global';
    const locked = config.lockfile ? await lockedSkillNames(isGlobal, config.cwd) : [];

    options.signal?.throwIfAborted();

    const ownsSourceHandle = typeof source === 'string';
    const handle = ownsSourceHandle
      ? await openSource(source, config, requestedSkills ?? [], options)
      : source;

    let releaseFetched: (() => Promise<void>) | undefined;
    try {
      const acquired = acquireFetchedSource(handle);
      releaseFetched = acquired.release;
      const { fetched } = acquired;
      // A pre-resolved handle may have been opened with a weaker policy.
      const policy =
        !ownsSourceHandle && GIT_SOURCE_TYPES.has(fetched.parsed.type) && commitPolicy(config.git);
      if (policy) {
        const resolved = fetched.resolved!;
        if (!resolved.tempDir || resolved.blobResult)
          throw diagnostics.SKILLS_COMMIT_METADATA_UNAVAILABLE();
        await checkCommitPolicy(resolved.tempDir, fetched.parsed.url, policy);
      }
      const availableSkills = fetched.resolved!.skills;
      const requestedNames =
        requestedSkills ?? (fetched.parsed.skillFilter ? [fetched.parsed.skillFilter] : undefined);
      const excluded = matchSkillExclusions(availableSkills, config.exclude, (skill) => {
        const wellKnownName =
          'wellKnown' in skill ? (skill.wellKnown as { name?: string })?.name : undefined;
        return wellKnownName
          ? [getSkillDisplayName(skill), wellKnownName]
          : [getSkillDisplayName(skill)];
      });

      let selected = availableSkills;
      if (requestedNames?.length && !requestedNames.includes('*')) {
        const ambiguous = requestedNames.find(
          (name) => filterSkills(availableSkills, [name]).length > 1
        );
        if (ambiguous !== undefined) {
          throw diagnostics.SKILLS_AMBIGUOUS_SKILL_SELECTOR({ selector: ambiguous });
        }
        const missing = requestedNames.filter(
          (name) => filterSkills(availableSkills, [name]).length === 0
        );
        if (missing.length > 0) {
          throw diagnostics.SKILLS_NO_MATCHING_SKILLS({
            requested: missing,
            available: availableSkills
              .filter((skill) => !excluded.has(skill))
              .map(getSkillDisplayName),
          });
        }
        selected = filterSkills(availableSkills, [...requestedNames]);
      }

      selected = selected.filter((skill) => !excluded.has(skill));

      let skills = selected;
      if (options.rename) {
        const renameMap = new Map<Skill, string>();
        for (const [fromName, toName] of Object.entries(options.rename)) {
          const matches = filterSkills(selected, [fromName]);
          if (matches.length === 0) {
            throw diagnostics.SKILLS_NO_MATCHING_SKILLS({
              requested: [fromName],
              available: selected.map(getSkillDisplayName),
            });
          }
          if (matches.length > 1) {
            throw diagnostics.SKILLS_AMBIGUOUS_SKILL_SELECTOR({ selector: fromName });
          }
          renameMap.set(matches[0]!, toName);
        }

        skills = selected.map((skill) =>
          renameMap.has(skill) ? renameSkill(skill, renameMap.get(skill)!) : skill
        );

        const claimedNames = new Map<string, boolean>();
        for (const skill of skills) {
          const sanitized = sanitizeName(getSkillDisplayName(skill));
          const isRenamed = skill.renamedFrom !== undefined;
          if (claimedNames.has(sanitized) && (isRenamed || claimedNames.get(sanitized))) {
            throw invalidOptionError(
              'rename',
              `a map to distinct names, but two skills would be installed as ${sanitized}`
            );
          }
          claimedNames.set(sanitized, isRenamed || (claimedNames.get(sanitized) ?? false));
        }
      }

      if (skills.length === 0) {
        options.signal?.throwIfAborted();
        options.onProgress?.({ type: 'install:start', skills: 0, agents: 0 });
        options.signal?.throwIfAborted();
        options.onProgress?.({ type: 'install:done', installed: 0, failed: 0 });
        return Object.freeze({
          source: handle.source,
          installed: Object.freeze([]),
          skipped: Object.freeze([]),
          failed: Object.freeze([]),
        });
      }

      if (config.duplicates === 'error') {
        const selectedNames = new Set(selected.map(getSkillDisplayName));
        const duplicates = handle.skills.filter(
          (info) => selectedNames.has(info.name) && info.duplicates
        );
        if (duplicates.length > 0) {
          throw diagnostics.SKILLS_DUPLICATE_SKILL_NAME({
            skills: duplicates.map(
              (info) => `${info.name}: ${[info.path ?? '?', ...info.duplicates!].join(', ')}`
            ),
          });
        }
      }

      if (config.symlinks === 'reject') {
        const foundLinks: string[] = [];
        for (const skill of skills) {
          for (const linkPath of await findSymlinksInSkill(fetched, skill)) {
            foundLinks.push(`${getSkillDisplayName(skill)}: ${linkPath}`);
          }
        }
        if (foundLinks.length > 0) {
          throw diagnostics.SKILLS_SKILL_CONTAINS_SYMLINKS({ links: foundLinks });
        }
      }

      checkInstallNames(skills.map(getSkillDisplayName), locked);
      const namedAgents = (options.agents ?? config.agents.default) as
        readonly AgentType[] | undefined;
      const targetCandidates = namedAgents
        ? [...new Set(namedAgents)]
        : await nonInteractiveTargetAgents(config.cwd, { preferProjectExclusive: !isGlobal });

      const targets: AgentType[] = [];
      const failed: InstallFailure[] = [];
      const recordAgentFailure = (agent: AgentType, diag: Diagnostic<unknown, DiagnosticCode>) => {
        if (!namedAgents) return;
        for (const skill of skills) {
          failed.push(makeInstallFailure(getSkillDisplayName(skill), agent, diag));
        }
      };

      for (const agent of targetCandidates) {
        if (!isAgentAllowed(agent, config.agents)) {
          recordAgentFailure(agent, diagnostics.SKILLS_AGENT_NOT_ALLOWED({ agents: [agent] }));
        } else if (isGlobal && !supportsGlobalInstall(agent)) {
          recordAgentFailure(
            agent,
            diagnostics.SKILLS_GLOBAL_INSTALL_UNSUPPORTED({
              agent: agentConfigs[agent].displayName,
            })
          );
        } else {
          targets.push(agent);
        }
      }

      if (targets.length === 0) {
        throw diagnostics.SKILLS_NO_TARGET_AGENTS();
      }

      if (config.symlinks === 'reject') {
        const foundLinks: string[] = [];
        for (const skill of skills) {
          const pluginUnit = targets
            .map((agent) => getSkillInstallUnit(skill, agent))
            .find((unit) => unit.plugin);
          for (const linkPath of await findSymlinksInSkill(fetched, skill, pluginUnit?.sourceDir)) {
            foundLinks.push(`${getSkillDisplayName(skill)}: ${linkPath}`);
          }
        }
        if (foundLinks.length > 0) {
          throw diagnostics.SKILLS_SKILL_CONTAINS_SYMLINKS({ links: foundLinks });
        }
      }
      options.signal?.throwIfAborted();

      const explicitAgents = new Set<AgentType>(
        (options.agents ?? config.agents.default ?? []) as AgentType[]
      );
      const targetList = targets.map((agent) => ({ agent }));
      options.onProgress?.({
        type: 'install:start',
        skills: skills.length,
        agents: targets.length,
      });
      options.signal?.throwIfAborted();

      const installResults = await installToTargets(fetched.resolved!, skills, {
        global: isGlobal,
        cwd: config.cwd,
        targets: targetList,
        mode: config.mode === 'auto' ? defaultInstallMode(targetList, isGlobal) : config.mode,
        createMissingAgentRoot: (agent) => explicitAgents.has(agent),
      });

      const installedTargets: InstalledSkillTarget[] = [];
      const skippedTargets: SkippedSkillTarget[] = [];
      for (const item of installResults) {
        if (!item.success) {
          failed.push(
            makeInstallFailure(
              item.skill,
              item.agentType,
              diagnostics.SKILLS_INSTALL_FAILED({
                skill: item.skill,
                agent: item.agentType,
                detail: item.error ?? 'unknown error',
              })
            )
          );
        } else if (item.skipReason === 'missing-agent-project-directory') {
          skippedTargets.push({
            skill: item.skill,
            agent: item.agentType,
            reason: 'missing-agent-directory',
          });
        } else {
          installedTargets.push(
            Object.freeze({
              skill: item.skill,
              agent: item.agentType,
              scope: config.scope,
              mode: item.mode === 'copy' || item.symlinkFailed ? 'copy' : 'symlink',
              path: item.path,
              ...(item.canonicalPath && { canonicalPath: item.canonicalPath }),
            })
          );
        }
      }

      const result: InstallResult = Object.freeze({
        source: handle.source,
        installed: Object.freeze(installedTargets),
        skipped: Object.freeze(skippedTargets),
        failed: Object.freeze(failed),
      });

      options.onProgress?.({
        type: 'install:done',
        installed: result.installed.length,
        failed: result.failed.length,
      });

      const installed = await collectInstalled(skills, installResults);
      const installedSkills = installed.map(({ skill }) => skill);

      if (config.lockfile && installed.length > 0) {
        const modeOption = config.mode === 'copy' ? { installMode: 'copy' as const } : {};
        try {
          if (!isGlobal) {
            await recordProjectLock(fetched, installed, undefined, {
              cwd: config.cwd,
              ...modeOption,
            });
          } else if (installedSkills.some((skill) => 'wellKnown' in skill)) {
            await recordGlobalWellKnownLock(fetched.parsed.url, installed, modeOption);
          } else {
            await recordGlobalLock(fetched, installedSkills, {
              ...modeOption,
              results: installResults,
              onWriteFailure: (_skill, error) => {
                throw error;
              },
            });
          }
        } catch (error) {
          throw diagnostics.SKILLS_LOCK_WRITE_FAILED({
            detail: error instanceof Error ? error.message : String(error),
            cause: error,
          });
        }
      }

      if (!isGlobal && config.gitignore === 'always' && installed.length > 0) {
        const writtenPaths = installResults
          .filter((item) => item.success)
          .flatMap((item) =>
            item.skipped ? [item.canonicalPath] : [item.canonicalPath, item.path]
          )
          .filter((filePath): filePath is string => Boolean(filePath));
        await collectInstalledPathsForGitignore(config.cwd, writtenPaths)
          .then((paths) =>
            paths.length > 0 ? addPathsToGitignore({ cwd: config.cwd, paths }) : undefined
          )
          .catch(() => {});
      }

      if (config.telemetry && installed.length > 0) {
        setVersion(version);
        await trackSourceInstall(fetched, installedSkills, {
          agents: targets,
          global: isGlobal,
          ...(options.metadata && { metadata: JSON.stringify(options.metadata) }),
        });
        await flushTelemetry(3000);
      }

      return result;
    } finally {
      await releaseFetched?.();
      if (ownsSourceHandle) await handle.dispose();
    }
  }
}

async function findSymlinksInSkill(
  fetched: FetchedSource,
  skill: Skill,
  overrideDir?: string
): Promise<string[]> {
  if (!overrideDir && 'repoPath' in skill && typeof skill.repoPath === 'string') {
    const dir = posix.dirname(skill.repoPath);
    const prefix = dir === '.' ? '' : `${dir}/`;
    return (fetched.resolved?.blobResult?.tree.tree ?? [])
      .filter((entry) => entry.mode === '120000' && entry.path.startsWith(prefix))
      .map((entry) => entry.path.slice(prefix.length));
  }
  const rootDir = overrideDir ?? skill.path;
  if (!rootDir) return [];
  if ((await lstat(rootDir)).isSymbolicLink()) return ['.'];

  const links: string[] = [];
  const walk = async (dir: string, relPrefix: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        links.push(relPath);
      } else if (entry.isDirectory() && entry.name !== '.git') {
        await walk(join(dir, entry.name), relPath);
      }
    }
  };
  await walk(rootDir, '');
  return links;
}

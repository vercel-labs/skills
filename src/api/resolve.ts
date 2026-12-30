import { existsSync } from 'fs';
import { posix, relative, sep } from 'path';
import { fetchSource, releaseSource, type FetchedSource } from '../commands/add/pipeline.ts';
import { diagnostics, withWarnings } from '../diagnostics.ts';
import { getSkillDisplayName } from '../skills/discovery.ts';
import { getHeadCommit } from '../sources/git.ts';
import {
  lookupGitHubRepo,
  parseSource,
  resolveTreeRef,
  withCanonicalGitHubRepo,
  withGitHubRepoInfoCache,
} from '../sources/parser.ts';
import type { ParsedSource, Skill } from '../types.ts';
import { resolveConfig, type ResolvedConfig } from './config.ts';
import type { ResolveOptions, SkillInfo, SkillSource } from './types.ts';

interface HandleState {
  fetched: FetchedSource;
  disposed: boolean;
  activeUses: number;
  releasePromise: Promise<void> | null;
  releaseWaiters: Array<() => void>;
}

export const GIT_SOURCE_TYPES: ReadonlySet<ParsedSource['type']> = new Set([
  'github',
  'gitlab',
  'git',
]);
const handleStates = new WeakMap<SkillSource, HandleState>();

function finalizeHandleRelease(state: HandleState): Promise<void> {
  if (!state.releasePromise) {
    state.releasePromise = releaseSource(state.fetched).finally(() => {
      for (const resolveWaiter of state.releaseWaiters.splice(0)) resolveWaiter();
    });
  }
  return state.releasePromise;
}

function invalidOptionError(option: string, expected: string) {
  return diagnostics.SKILLS_INVALID_OPTION_VALUE({ option, expected });
}

function getSkillPath(fetched: FetchedSource, skill: Skill): string | undefined {
  if ('repoPath' in skill && typeof skill.repoPath === 'string') {
    return posix.dirname(skill.repoPath);
  }
  if (!fetched.resolved?.rootDir || !skill.path) return undefined;
  const relPath = relative(fetched.resolved.rootDir, skill.path);
  return relPath === '' ? '.' : relPath.split(sep).join('/');
}

export async function resolveSource(
  source: string,
  options: ResolveOptions = {}
): Promise<SkillSource> {
  const config = resolveConfig(options);
  return withWarnings(options.onWarning, () =>
    withGitHubRepoInfoCache(() => openSource(source, config, [], options))
  );
}

export async function openSource(
  input: string,
  config: ResolvedConfig,
  requestedSkills: readonly string[],
  options: Pick<ResolveOptions, 'signal' | 'onProgress' | 'ref'>
): Promise<SkillSource> {
  if (typeof input !== 'string' || !input.trim()) {
    throw invalidOptionError('source', 'a non-empty string');
  }

  let parsed = await resolveTreeRef(input, parseSource(input, { cwd: config.cwd }));
  if (options.ref !== undefined) {
    if (typeof options.ref !== 'string' || !options.ref.trim()) {
      throw invalidOptionError('ref', 'a non-empty string');
    }
    if (!GIT_SOURCE_TYPES.has(parsed.type)) {
      throw invalidOptionError('ref', 'used only with git sources');
    }
    parsed = { ...parsed, ref: options.ref };
  }

  options.signal?.throwIfAborted();
  if (parsed.type === 'local' && !existsSync(parsed.localPath!)) {
    throw diagnostics.SKILLS_LOCAL_PATH_NOT_FOUND({ path: parsed.localPath! });
  }

  const skillFilters =
    requestedSkills.length > 0
      ? [...requestedSkills]
      : parsed.skillFilter
        ? [parsed.skillFilter]
        : [];

  options.onProgress?.({ type: 'resolve:start', source: input });
  const repoInfoPromise = lookupGitHubRepo(parsed);
  const rawFetched = await fetchSource({
    parsed,
    skills: skillFilters,
    fullDepth: config.fullDepth,
    includeInternal: config.includeInternal || skillFilters.length > 0,
    includeDuplicateNames: true,
    git: config.git,
    maxIndexBytes: config.wellKnown.maxIndexSize,
  });

  if (!rawFetched.resolved) {
    throw diagnostics.is(rawFetched.cause)
      ? rawFetched.cause
      : diagnostics.SKILLS_SOURCE_FETCH_FAILED({
          source: input,
          detail: rawFetched.error ?? 'unknown error',
          cause: rawFetched.cause,
        });
  }

  rawFetched.parsed = withCanonicalGitHubRepo(parsed, (await repoInfoPromise)?.fullName);

  const firstByName = new Map<string, Skill>();
  const duplicatePaths = new Map<Skill, string[]>();
  for (const skill of rawFetched.resolved.skills) {
    const displayName = getSkillDisplayName(skill);
    const existing = firstByName.get(displayName);
    if (!existing) {
      firstByName.set(displayName, skill);
    } else {
      const skillRelPath = getSkillPath(rawFetched, skill);
      if (skillRelPath !== undefined) {
        duplicatePaths.set(existing, [...(duplicatePaths.get(existing) ?? []), skillRelPath]);
      }
    }
  }

  const fetched: FetchedSource = {
    ...rawFetched,
    resolved: { ...rawFetched.resolved, skills: [...firstByName.values()] },
  };

  const skillInfos: SkillInfo[] = fetched.resolved!.skills.map((skill) => {
    const skillRelPath = getSkillPath(fetched, skill);
    const duplicates = duplicatePaths.get(skill);
    return Object.freeze({
      name: getSkillDisplayName(skill),
      description: skill.description,
      ...(skillRelPath !== undefined && { path: skillRelPath }),
      ...(duplicates && { duplicates: Object.freeze(duplicates) }),
      ...(skill.pluginNames?.[0] && { pluginName: skill.pluginNames[0] }),
      ...(skill.metadata && { metadata: Object.freeze({ ...skill.metadata }) }),
    });
  });

  const { resolved, parsed: parsedSource } = fetched;
  const commit =
    GIT_SOURCE_TYPES.has(parsedSource.type) && resolved!.tempDir && !resolved!.blobResult
      ? ((await getHeadCommit(resolved!.tempDir)) ?? undefined)
      : undefined;

  const state: HandleState = {
    fetched,
    disposed: false,
    activeUses: 0,
    releasePromise: null,
    releaseWaiters: [],
  };
  const handle: SkillSource = Object.freeze({
    source: Object.freeze({
      input,
      type: parsedSource.type,
      url: parsedSource.url,
      ...(parsedSource.ref && { ref: parsedSource.ref }),
      ...(commit && { commit }),
      ...(parsedSource.subpath && { subpath: parsedSource.subpath }),
    }),
    skills: Object.freeze(skillInfos),
    async dispose() {
      state.disposed = true;
      if (state.activeUses === 0) {
        await finalizeHandleRelease(state);
        return;
      }
      if (state.releasePromise) {
        await state.releasePromise;
        return;
      }
      await new Promise<void>((resolveWaiter) => {
        state.releaseWaiters.push(resolveWaiter);
      });
    },
  });
  handleStates.set(handle, state);

  if (options.signal?.aborted) {
    await handle.dispose();
    options.signal.throwIfAborted();
  }
  if (handle.skills.length === 0) {
    await handle.dispose();
    throw diagnostics.SKILLS_NO_VALID_SKILLS();
  }

  options.onProgress?.({
    type: 'resolve:done',
    source: handle.source,
    skills: handle.skills.length,
  });
  return handle;
}

export function acquireFetchedSource(handle: SkillSource): {
  fetched: FetchedSource;
  release: () => Promise<void>;
} {
  const state = handleStates.get(handle);
  if (!state) {
    throw invalidOptionError(
      'source',
      'a source string or a SkillSource returned by resolveSource()'
    );
  }
  if (state.disposed) {
    throw diagnostics.SKILLS_SOURCE_DISPOSED();
  }
  state.activeUses += 1;
  let released = false;
  return {
    fetched: state.fetched,
    async release() {
      if (released) return;
      released = true;
      state.activeUses -= 1;
      if (state.disposed && state.activeUses === 0) {
        await finalizeHandleRelease(state);
      }
    },
  };
}

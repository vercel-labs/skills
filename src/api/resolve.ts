import { existsSync } from 'fs';
import { posix, relative, sep } from 'path';
import { fetchSource, releaseSource, type FetchedSource } from '../commands/add/pipeline.ts';
import { diagnostics as d, withWarnings } from '../diagnostics.ts';
import { getSkillDisplayName as disp } from '../skills/discovery.ts';
import { getHeadCommit } from '../sources/git.ts';
import { lookupGitHubRepo, parseSource, withCanonicalGitHubRepo } from '../sources/parser.ts';
import type { ParsedSource, Skill } from '../types.ts';
import { resolveConfig, type ResolvedConfig } from './config.ts';
import type * as T from './types.ts';

const GIT_TYPES: ReadonlySet<ParsedSource['type']> = new Set(['github', 'gitlab', 'git']);
const states = new WeakMap<T.SkillSource, { fetched: FetchedSource; disposed: boolean }>();
const f = Object.freeze;
const bad = (option: string, expected: string) =>
  d.SKILLS_INVALID_OPTION_VALUE({ option, expected });
const skillPath = ({ resolved }: FetchedSource, s: Skill): string | undefined => {
  if ('repoPath' in s && typeof s.repoPath === 'string') return posix.dirname(s.repoPath);
  if (!resolved?.rootDir || !s.path) return undefined;
  const rel = relative(resolved.rootDir, s.path);
  return rel === '' ? '.' : rel.split(sep).join('/');
};

export async function resolveSource(
  source: string,
  options: T.ResolveOptions = {}
): Promise<T.SkillSource> {
  const cfg = resolveConfig(options);
  return withWarnings(options.onWarning, () => openSource(source, cfg, [], options));
}
export async function openSource(
  input: string,
  cfg: ResolvedConfig,
  req: readonly string[],
  opts: Pick<T.ResolveOptions, 'signal' | 'onProgress' | 'ref'>
): Promise<T.SkillSource> {
  if (typeof input !== 'string' || !input.trim()) throw bad('source', 'a non-empty string');
  let parsed = parseSource(input, { cwd: cfg.cwd });
  if (opts.ref !== undefined) {
    if (typeof opts.ref !== 'string' || !opts.ref.trim()) throw bad('ref', 'a non-empty string');
    if (!GIT_TYPES.has(parsed.type)) throw bad('ref', 'used only with git sources');
    parsed = { ...parsed, ref: opts.ref };
  }
  opts.signal?.throwIfAborted();
  if (parsed.type === 'local' && !existsSync(parsed.localPath!))
    throw d.SKILLS_LOCAL_PATH_NOT_FOUND({ path: parsed.localPath! });
  const skills = req.length ? [...req] : parsed.skillFilter ? [parsed.skillFilter] : [];
  opts.onProgress?.({ type: 'resolve:start', source: input });
  const repoInfo = lookupGitHubRepo(parsed);
  const raw = await fetchSource({
    parsed,
    skills,
    fullDepth: cfg.fullDepth,
    includeInternal: cfg.includeInternal || skills.length > 0,
    includeDuplicateNames: true,
  });
  if (!raw.resolved)
    throw d.is(raw.cause)
      ? raw.cause
      : d.SKILLS_SOURCE_FETCH_FAILED({
          source: input,
          detail: raw.error ?? 'unknown error',
          cause: raw.cause,
        });
  raw.parsed = withCanonicalGitHubRepo(parsed, (await repoInfo)?.fullName);

  const first = new Map<string, Skill>();
  const dupes = new Map<Skill, string[]>();
  for (const s of raw.resolved.skills) {
    const w = first.get(disp(s));
    if (!w) first.set(disp(s), s);
    else {
      const p = skillPath(raw, s);
      if (p !== undefined) dupes.set(w, [...(dupes.get(w) ?? []), p]);
    }
  }
  const fetched: FetchedSource = {
    ...raw,
    resolved: { ...raw.resolved, skills: [...first.values()] },
  };
  const infos: T.SkillInfo[] = fetched.resolved!.skills.map((s) => {
    const p = skillPath(fetched, s);
    const others = dupes.get(s);
    return f({
      name: disp(s),
      description: s.description,
      ...(p !== undefined && { path: p }),
      ...(others && { duplicates: f(others) }),
      ...(s.pluginName && { pluginName: s.pluginName }),
      ...(s.metadata && { metadata: f({ ...s.metadata }) }),
    });
  });
  const { resolved, parsed: p2 } = fetched;
  const commit =
    GIT_TYPES.has(p2.type) && resolved!.tempDir && !resolved!.blobResult
      ? ((await getHeadCommit(resolved!.tempDir)) ?? undefined)
      : undefined;
  const state = { fetched, disposed: false };
  const handle: T.SkillSource = f({
    source: f({
      input,
      type: p2.type,
      url: p2.url,
      ...(p2.ref && { ref: p2.ref }),
      ...(commit && { commit }),
      ...(p2.subpath && { subpath: p2.subpath }),
    }),
    skills: f(infos),
    async dispose() {
      if (!state.disposed) ((state.disposed = true), await releaseSource(fetched));
    },
  });
  states.set(handle, state);
  if (opts.signal?.aborted) {
    await handle.dispose();
    opts.signal.throwIfAborted();
  }
  if (!handle.skills.length) {
    await handle.dispose();
    throw d.SKILLS_NO_VALID_SKILLS();
  }
  opts.onProgress?.({ type: 'resolve:done', source: handle.source, skills: handle.skills.length });
  return handle;
}
export const getFetchedSource = (handle: T.SkillSource): FetchedSource => {
  const st = states.get(handle);
  if (!st) throw bad('source', 'a source string or a SkillSource returned by resolveSource()');
  if (st.disposed) throw d.SKILLS_SOURCE_DISPOSED();
  return st.fetched;
};

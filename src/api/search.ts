import { diagnostics as d } from '../diagnostics.ts';
import { fetchSearchMatches, normalizeSearchOwner, searchRankedSkills } from '../sources/search.ts';
import type { SearchOptions, SearchResult } from './types.ts';

export async function searchSkills(
  query: string,
  options: SearchOptions = {}
): Promise<SearchResult> {
  const { limit = 10, signal } = options;
  signal?.throwIfAborted();
  const bad = (option: string, expected: string) =>
    d.SKILLS_INVALID_OPTION_VALUE({ option, expected });
  if (typeof query !== 'string' || !query.trim()) throw bad('query', 'a non-empty string');
  const owner = typeof options.owner === 'string' ? normalizeSearchOwner(options.owner) : undefined;
  if (options.owner !== undefined && !owner) throw bad('owner', 'a valid GitHub owner');
  if (!Number.isSafeInteger(limit) || limit < 1) throw bad('limit', 'a positive integer');
  try {
    const { skills, exactCount } = await searchRankedSkills(query.trim(), (t) =>
      fetchSearchMatches(t, owner, signal)
    );
    signal?.throwIfAborted();
    return Object.freeze({
      skills: Object.freeze(
        skills.slice(0, limit).map((s, i) =>
          Object.freeze({
            name: s.name,
            source: `${s.source || s.slug.split('/').slice(0, -1).join('/')}@${s.name}`,
            match: i < exactCount ? ('exact' as const) : ('partial' as const),
            ...(typeof s.installs === 'number' && { installs: s.installs }),
            ...(s.slug && { url: `https://skills.sh/${s.slug}` }),
          })
        )
      ),
    });
  } catch (err) {
    signal?.throwIfAborted();
    if (d.SKILLS_SEARCH_FAILED.is(err)) throw err;
    throw d.SKILLS_SEARCH_FAILED({
      detail: err instanceof Error ? err.message : String(err),
      cause: err,
    });
  }
}

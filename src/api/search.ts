import { diagnostics } from '../diagnostics.ts';
import { fetchSearchMatches, normalizeSearchOwner, searchRankedSkills } from '../sources/search.ts';
import type { SearchOptions, SearchResult } from './types.ts';

function invalidOptionError(option: string, expected: string) {
  return diagnostics.SKILLS_INVALID_OPTION_VALUE({ option, expected });
}

export async function searchSkills(
  query: string,
  options: SearchOptions = {}
): Promise<SearchResult> {
  const { limit = 10, signal } = options;
  signal?.throwIfAborted();

  if (typeof query !== 'string' || !query.trim()) {
    throw invalidOptionError('query', 'a non-empty string');
  }
  const owner = typeof options.owner === 'string' ? normalizeSearchOwner(options.owner) : undefined;
  if (options.owner !== undefined && !owner) {
    throw invalidOptionError('owner', 'a valid GitHub owner');
  }
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw invalidOptionError('limit', 'a positive integer');
  }

  try {
    const { skills, exactCount } = await searchRankedSkills(query.trim(), (term) =>
      fetchSearchMatches(term, owner, signal)
    );
    signal?.throwIfAborted();

    return Object.freeze({
      skills: Object.freeze(
        skills.slice(0, limit).map((skill, index) =>
          Object.freeze({
            name: skill.name,
            source: `${skill.source || skill.slug.split('/').slice(0, -1).join('/')}@${skill.name}`,
            match: index < exactCount ? ('exact' as const) : ('partial' as const),
            ...(typeof skill.installs === 'number' && { installs: skill.installs }),
            ...(skill.slug && { url: `https://skills.sh/${skill.slug}` }),
          })
        )
      ),
    });
  } catch (error) {
    signal?.throwIfAborted();
    if (diagnostics.SKILLS_SEARCH_FAILED.is(error)) throw error;
    throw diagnostics.SKILLS_SEARCH_FAILED({
      detail: error instanceof Error ? error.message : String(error),
      cause: error,
    });
  }
}

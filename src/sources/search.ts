import { diagnostics } from '../diagnostics.ts';
import { sanitizeMetadata } from '../skills/sanitize.ts';

const DEFAULT_SEARCH_API_BASE = 'https://skills.sh';
const SEARCH_TIMEOUT_MS = 10_000;
const GITHUB_OWNER_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,38})$/i;

export function getSearchApiBase(): string {
  const base = sanitizeMetadata(process.env.SKILLS_API_URL || '');
  let end = base.length;
  while (end > 0 && base.charCodeAt(end - 1) === 47) end--;
  return base.slice(0, end) || DEFAULT_SEARCH_API_BASE;
}

// Backfill sparse multi-term queries by searching for fewer terms and appending partial matches.
const MIN_EXACT_RESULTS = 10;
const MAX_FALLBACK_SEARCHES = 6;
const MAX_MERGED_RESULTS = 25;

// Left out of a sentence, to spend its few fallback searches on the topic.
const STOP_WORDS = new Set(
  (
    'a about all an and any are as at be but by can could do does each every find for from ' +
    'get had has have help how i if in into is it its like looking me my need new no not of ' +
    'on only or our out over please recommend set should show skill skills so some suggest ' +
    'than that the their them then there these they this those through to up us use using ' +
    'want was way we what when where which who will with without would you your'
  ).split(' ')
);

export interface SearchSkill {
  name: string;
  slug: string;
  source: string;
  installs: number;
}

export interface RankedSearchResult {
  skills: SearchSkill[];
  exactCount: number;
}

export function normalizeSearchOwner(value: string): string | undefined {
  const owner = value.trim().toLowerCase();
  return GITHUB_OWNER_PATTERN.test(owner) ? owner : undefined;
}

export async function fetchSearchMatches(
  query: string,
  owner?: string,
  signal?: AbortSignal
): Promise<SearchSkill[]> {
  const params = new URLSearchParams({ q: query, ...(owner ? { owner } : {}) });
  const deadline = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
  const response = await fetch(`${getSearchApiBase()}/api/search?${params}`, {
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  });
  if (!response.ok) {
    throw diagnostics.SKILLS_SEARCH_FAILED({ detail: `HTTP ${response.status}` });
  }
  const { skills } = (await response.json()) as {
    skills: Array<{ id: string; name: string; installs: number; source?: string }>;
  };
  return skills.map((skill) => {
    const slug = sanitizeMetadata(skill.id);
    return {
      name: sanitizeMetadata(skill.name),
      slug,
      source: sanitizeMetadata(skill.source || '') || slug.split('/').slice(0, -1).join('/'),
      installs: skill.installs,
    };
  });
}

function getFallbackSearches(query: string): string[] {
  const words = query.trim().split(/\s+/);
  const terms = [...new Set(words)];
  if (terms.length < 2) return [];
  if (terms.length <= MAX_FALLBACK_SEARCHES) {
    return terms.map((_, droppedIndex) =>
      terms.filter((_, termIndex) => termIndex !== droppedIndex).join(' ')
    );
  }

  // Dropping one word is not enough for a sentence, so search for pairs of neighboring keywords.
  const keywords = words.filter((word) => {
    const bare = word.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    return bare && !STOP_WORDS.has(bare);
  });
  if (keywords.length < 2) return keywords;
  const pairs = keywords.slice(1).map((keyword, index) => `${keywords[index]} ${keyword}`);
  return [...new Set(pairs)].slice(0, MAX_FALLBACK_SEARCHES);
}

export async function searchRankedSkills(
  query: string,
  fetchMatches: (query: string) => Promise<SearchSkill[]>
): Promise<RankedSearchResult> {
  const exact = await fetchMatches(query);
  const subqueries = exact.length < MIN_EXACT_RESULTS ? getFallbackSearches(query) : [];
  if (subqueries.length === 0) return { skills: exact, exactCount: exact.length };

  const partialLists = await Promise.all(
    subqueries.map((subquery) => fetchMatches(subquery).catch(() => []))
  );

  const seenSlugs = new Set(exact.map((skill) => skill.slug));
  const candidates = new Map<string, { skill: SearchSkill; hits: number; bestRank: number }>();
  for (const list of partialLists) {
    list.forEach((skill, rank) => {
      if (seenSlugs.has(skill.slug)) return;
      const entry = candidates.get(skill.slug);
      if (entry) {
        entry.hits += 1;
        entry.bestRank = Math.min(entry.bestRank, rank);
      } else {
        candidates.set(skill.slug, { skill, hits: 1, bestRank: rank });
      }
    });
  }

  const partial = [...candidates.values()]
    .sort(
      (a, b) =>
        b.hits - a.hits ||
        a.bestRank - b.bestRank ||
        (b.skill.installs || 0) - (a.skill.installs || 0)
    )
    .slice(0, Math.max(0, MAX_MERGED_RESULTS - exact.length))
    .map((entry) => entry.skill);

  return { skills: [...exact, ...partial], exactCount: exact.length };
}

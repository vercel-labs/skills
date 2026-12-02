import { diagnostics } from '../diagnostics.ts';
import { sanitizeMetadata } from '../skills/sanitize.ts';

// API endpoint for skills search
const SEARCH_API_BASE = process.env.SKILLS_API_URL || 'https://skills.sh';
const GITHUB_OWNER_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,38})$/i;

export interface SearchSkill {
  name: string;
  slug: string;
  source: string;
  installs: number;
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
  const params = new URLSearchParams({ q: query });
  if (owner) params.set('owner', owner);
  const res = await fetch(`${SEARCH_API_BASE}/api/search?${params.toString()}`, { signal });
  if (!res.ok) throw diagnostics.SKILLS_SEARCH_FAILED({ detail: `HTTP ${res.status}` });

  const data = (await res.json()) as {
    skills: Array<{
      id: string;
      name: string;
      installs: number;
      source: string;
    }>;
  };
  return data.skills.map((skill) => ({
    name: sanitizeMetadata(skill.name),
    slug: sanitizeMetadata(skill.id),
    source: sanitizeMetadata(skill.source || ''),
    installs: skill.installs,
  }));
}

// The search API requires every query term to match, so one extra word (e.g.
// "next bundle analyzer") can hide an otherwise relevant skill. When a
// multi-term query returns few results, retry with each term dropped and
// append those partial matches after the exact ones.
const MIN_EXACT_RESULTS = 10;
const MAX_FALLBACK_TERMS = 6;
const MAX_MERGED_RESULTS = 25;

export interface RankedSearchResult {
  skills: SearchSkill[];
  /** Number of leading results that matched every query term. */
  exactCount: number;
}

export async function searchRankedSkills(
  query: string,
  fetchMatches: (query: string) => Promise<SearchSkill[]>
): Promise<RankedSearchResult> {
  const exact = await fetchMatches(query);
  const terms = [...new Set(query.trim().split(/\s+/).filter(Boolean))];

  if (exact.length >= MIN_EXACT_RESULTS || terms.length < 2 || terms.length > MAX_FALLBACK_TERMS) {
    return { skills: exact, exactCount: exact.length };
  }

  const subqueries = terms.map((_, i) => terms.filter((_, j) => j !== i).join(' '));
  const partialLists = await Promise.allSettled(subqueries.map((q) => fetchMatches(q)));

  const seen = new Set(exact.map((skill) => skill.slug));
  const candidates = new Map<string, { skill: SearchSkill; hits: number; bestRank: number }>();
  for (const list of partialLists) {
    if (list.status === 'rejected') continue;
    list.value.forEach((skill, rank) => {
      if (seen.has(skill.slug)) return;
      const entry = candidates.get(skill.slug);
      if (entry) {
        entry.hits++;
        entry.bestRank = Math.min(entry.bestRank, rank);
      } else {
        candidates.set(skill.slug, { skill, hits: 1, bestRank: rank });
      }
    });
  }

  if (exact.length === 0 && candidates.size === 0) {
    const failed = partialLists.find((list) => list.status === 'rejected');
    if (failed) throw failed.reason;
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

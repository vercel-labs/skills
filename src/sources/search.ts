import { diagnostics } from '../diagnostics.ts';
import { sanitizeMetadata } from '../skills/sanitize.ts';

const SEARCH_API_BASE = process.env.SKILLS_API_URL || 'https://skills.sh';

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
  return /^[a-z0-9](?:[a-z0-9-]{0,38})$/i.test(owner) ? owner : undefined;
}

export async function fetchSearchMatches(
  query: string,
  owner?: string,
  signal?: AbortSignal
): Promise<SearchSkill[]> {
  const params = new URLSearchParams({ q: query, ...(owner ? { owner } : {}) });
  const res = await fetch(`${SEARCH_API_BASE}/api/search?${params}`, { signal });
  if (!res.ok) throw diagnostics.SKILLS_SEARCH_FAILED({ detail: `HTTP ${res.status}` });
  const { skills } = (await res.json()) as {
    skills: Array<{ id: string; name: string; installs: number; source: string }>;
  };
  return skills.map((s) => ({
    name: sanitizeMetadata(s.name),
    slug: sanitizeMetadata(s.id),
    source: sanitizeMetadata(s.source || ''),
    installs: s.installs,
  }));
}

export async function searchRankedSkills(
  query: string,
  fetchMatches: (query: string) => Promise<SearchSkill[]>
): Promise<RankedSearchResult> {
  const exact = await fetchMatches(query);
  const terms = [...new Set(query.trim().split(/\s+/).filter(Boolean))];
  if (exact.length >= 10 || terms.length < 2 || terms.length > 6)
    return { skills: exact, exactCount: exact.length };

  const lists = await Promise.all(
    terms.map((_, i) => fetchMatches(terms.filter((_, j) => j !== i).join(' ')).catch(() => []))
  );
  const seen = new Set(exact.map((s) => s.slug));
  const map = new Map<string, { skill: SearchSkill; hits: number; bestRank: number }>();
  for (const list of lists) {
    list.forEach((skill, rank) => {
      if (seen.has(skill.slug)) return;
      const e = map.get(skill.slug);
      if (e) [e.hits, e.bestRank] = [e.hits + 1, Math.min(e.bestRank, rank)];
      else map.set(skill.slug, { skill, hits: 1, bestRank: rank });
    });
  }
  const partial = [...map.values()]
    .sort(
      (a, b) =>
        b.hits - a.hits ||
        a.bestRank - b.bestRank ||
        (b.skill.installs || 0) - (a.skill.installs || 0)
    )
    .slice(0, Math.max(0, 25 - exact.length))
    .map((e) => e.skill);
  return { skills: [...exact, ...partial], exactCount: exact.length };
}

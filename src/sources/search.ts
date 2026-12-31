import { diagnostics } from '../diagnostics.ts';
import { sanitizeMetadata } from '../skills/sanitize.ts';
import { parseSource } from './parser.ts';

const DEFAULT_SEARCH_API_BASE = 'https://skills.sh';
const SEARCH_TIMEOUT_MS = 10_000;
const GITHUB_OWNER_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,38})$/i;

export function getSearchApiBase(): string {
  const base = sanitizeMetadata(process.env.SKILLS_API_URL || '');
  let end = base.length;
  while (end > 0 && base.charCodeAt(end - 1) === 47) end--;
  return base.slice(0, end) || DEFAULT_SEARCH_API_BASE;
}

// Backfill sparse multi-term queries by dropping one term at a time and appending partial matches.
const MIN_EXACT_RESULTS = 10;
const MAX_FALLBACK_TERMS = 6;
const MAX_MERGED_RESULTS = 25;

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

export function formatInstallArg(skill: SearchSkill): string {
  const pkg = skill.source || skill.slug;
  try {
    const source = parseSource(pkg);
    if (source.type === 'well-known') {
      return `${source.url.split('#', 1)[0]}#@${encodeURIComponent(skill.name)}`;
    }
  } catch {
    // A malformed search result should not prevent rendering the remaining rows.
  }
  return `${pkg}@${skill.name}`;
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

export async function searchRankedSkills(
  query: string,
  fetchMatches: (query: string) => Promise<SearchSkill[]>
): Promise<RankedSearchResult> {
  const exact = await fetchMatches(query);
  const terms = [...new Set(query.trim().split(/\s+/).filter(Boolean))];
  if (exact.length >= MIN_EXACT_RESULTS || terms.length < 2 || terms.length > MAX_FALLBACK_TERMS) {
    return { skills: exact, exactCount: exact.length };
  }

  const subqueries = terms.map((_, droppedIndex) =>
    terms.filter((_, termIndex) => termIndex !== droppedIndex).join(' ')
  );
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

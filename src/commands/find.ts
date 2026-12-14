import * as readline from 'readline';
import type { Diagnostic } from 'nostics';
import type { SkillsConfig } from '../api/types.ts';
import { runAdd, parseAddOptions } from './add/add.ts';
import { diagnostics, formatError } from '../diagnostics.ts';
import { parseCliArgs } from './args.ts';
import {
  fetchSearchMatches,
  getSearchApiBase,
  normalizeSearchOwner,
  searchRankedSkills,
  type SearchSkill,
} from '../sources/search.ts';
import { track } from '../utils/telemetry.ts';
import { isRepoPrivate } from '../sources/parser.ts';
import { isRunningInAgent } from '../agents/detect.ts';
import { BOLD, CYAN, DIM, RESET, TEXT } from '../ui/color.ts';

function formatInstalls(count: number): string {
  if (!count || count <= 0) return '';
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, '')}M installs`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1).replace(/\.0$/, '')}K installs`;
  return `${count} install${count === 1 ? '' : 's'}`;
}

export interface FindOptions {
  owner?: string;
}

export interface ParseFindOptionsResult {
  query: string;
  options: FindOptions;
  errors: Diagnostic[];
}

export function parseFindOptions(args: string[]): ParseFindOptionsResult {
  const { values, positionals, errors } = parseCliArgs(args, {
    owner: { type: 'string', value: 'a GitHub owner' },
    'no-config': { type: 'boolean' },
    'no-telemetry': { type: 'boolean' },
  });
  const options: FindOptions = {};

  const ownerValue = values.owner?.at(-1);
  if (ownerValue !== undefined) {
    const owner = normalizeSearchOwner(ownerValue);
    if (owner) {
      options.owner = owner;
    } else {
      errors.push(
        diagnostics.SKILLS_INVALID_OPTION_VALUE({
          option: '--owner',
          expected: 'a valid GitHub owner',
        })
      );
    }
  }

  return { query: positionals.join(' '), options, errors };
}

export function searchSkillsAPI(query: string, owner?: string): Promise<SearchSkill[]> {
  return fetchSearchMatches(query, owner).catch(() => []);
}

export function searchSkills(query: string, owner?: string) {
  return searchRankedSkills(query, (term) => searchSkillsAPI(term, owner));
}

const HIDE_CURSOR = '\x1b[?25l';
const SHOW_CURSOR = '\x1b[?25h';
const CLEAR_DOWN = '\x1b[J';
const moveUp = (lines: number) => `\x1b[${lines}A`;
const moveToColumn = (column: number) => `\x1b[${column}G`;

// Custom fzf-style search prompt using raw readline
async function runSearchPrompt(initialQuery = '', owner?: string): Promise<SearchSkill | null> {
  let results: SearchSkill[] = [];
  let selectedIndex = 0;
  let query = initialQuery;
  let loading = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let lastRenderedLines = 0;

  const { stdin, stdout } = process;
  if (stdin.isTTY) stdin.setRawMode(true);
  readline.emitKeypressEvents(stdin);
  stdin.resume();
  stdout.write(HIDE_CURSOR);

  function render(): void {
    // Move cursor up to overwrite previous render and clear ghost trails
    if (lastRenderedLines > 0) {
      stdout.write(moveUp(lastRenderedLines) + moveToColumn(1));
    }
    stdout.write(CLEAR_DOWN);

    const lines = [`${TEXT}Search skills:${RESET} ${query}${BOLD}_${RESET}`, ''];

    // Keep showing existing results while loading new ones
    if (query.length < 2) {
      lines.push(`${DIM}Start typing to search (min 2 chars)${RESET}`);
    } else if (results.length === 0) {
      lines.push(`${DIM}${loading ? 'Searching…' : 'No skills found'}${RESET}`);
    } else {
      for (const [index, skill] of results.slice(0, 8).entries()) {
        const isSelected = index === selectedIndex;
        const arrow = isSelected ? `${BOLD}>${RESET}` : ' ';
        const name = `${isSelected ? BOLD : TEXT}${skill.name}${RESET}`;
        const source = skill.source ? ` ${DIM}${skill.source}${RESET}` : '';
        const installs = formatInstalls(skill.installs);
        const installsBadge = installs ? ` ${CYAN}${installs}${RESET}` : '';
        const loadingIndicator = loading && index === 0 ? ` ${DIM}…${RESET}` : '';
        lines.push(`  ${arrow} ${name}${source}${installsBadge}${loadingIndicator}`);
      }
    }

    lines.push('', `${DIM}up/down navigate | enter select | esc cancel${RESET}`);
    stdout.write(lines.join('\n') + '\n');
    lastRenderedLines = lines.length;
  }

  function triggerSearch(nextQuery: string): void {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    loading = false;

    if (nextQuery.length < 2) {
      results = [];
      selectedIndex = 0;
      render();
      return;
    }

    loading = true;
    render();

    // Adaptive debounce: shorter queries wait longer while the user is still typing
    // (2 chars: 250ms, 3 chars: 200ms, 4+ chars: 150ms).
    const debounceMs = Math.max(150, 350 - nextQuery.length * 50);
    debounceTimer = setTimeout(async () => {
      try {
        results = (await searchSkills(nextQuery, owner)).skills;
        selectedIndex = 0;
      } catch {
        results = [];
      } finally {
        loading = false;
        debounceTimer = null;
        render();
      }
    }, debounceMs);
  }

  if (initialQuery) triggerSearch(initialQuery);
  render();

  return new Promise((resolve) => {
    function finish(selected: SearchSkill | null): void {
      stdin.removeListener('keypress', handleKeypress);
      if (stdin.isTTY) stdin.setRawMode(false);
      stdout.write(SHOW_CURSOR);
      // Pause stdin to fully release it for child processes
      stdin.pause();
      resolve(selected);
    }

    function handleKeypress(_ch: string | undefined, key: readline.Key): void {
      if (!key) return;
      if (key.name === 'escape' || (key.ctrl && key.name === 'c')) {
        finish(null);
        return;
      }
      if (key.name === 'return') {
        finish(results[selectedIndex] || null);
        return;
      }
      if (key.name === 'up' || (key.ctrl && key.name === 'p')) {
        selectedIndex = Math.max(0, selectedIndex - 1);
        render();
        return;
      }
      if (key.name === 'down' || (key.ctrl && key.name === 'n')) {
        selectedIndex = Math.min(Math.max(0, results.length - 1), selectedIndex + 1);
        render();
        return;
      }
      if (key.name === 'backspace') {
        if (query.length > 0) {
          query = query.slice(0, -1);
          triggerSearch(query);
        }
        return;
      }
      if (
        key.sequence?.length === 1 &&
        !key.ctrl &&
        !key.meta &&
        key.sequence >= ' ' &&
        key.sequence <= '~'
      ) {
        query += key.sequence;
        triggerSearch(query);
      }
    }

    stdin.on('keypress', handleKeypress);
  });
}

function parseOwnerRepoFromPackage(pkg: string): { owner: string; repo: string } | null {
  const atIndex = pkg.lastIndexOf('@');
  const repoPath = atIndex > 0 ? pkg.slice(0, atIndex) : pkg;
  const match = repoPath.match(/^([^/]+)\/([^/]+)$/);
  return match ? { owner: match[1]!, repo: match[2]! } : null;
}

export async function runFind(
  args: string[],
  parsed: ParseFindOptionsResult = parseFindOptions(args),
  config?: SkillsConfig
): Promise<void> {
  const { query, options, errors } = parsed;
  const { owner } = options;

  if (errors.length > 0) {
    for (const error of errors) console.error(formatError(error));
    console.error('Usage: npx skills find <query> [--owner <owner>]');
    process.exitCode = 1;
    return;
  }

  // Non-interactive mode: print results and exit
  if (query) {
    const { skills: results, exactCount } = await searchSkills(query, owner);
    track({ event: 'find', query, resultCount: String(results.length) });

    if (results.length === 0) {
      const ownerSuffix = owner ? ` from owner "${owner}"` : '';
      console.log(`${DIM}No skills found for "${query}"${ownerSuffix}${RESET}`);
      return;
    }

    const searchApiBase = getSearchApiBase();
    console.log(`${DIM}Install with${RESET} npx skills add <owner/repo@skill>\n`);
    for (const [index, skill] of results.entries()) {
      if (index === exactCount) {
        const heading =
          exactCount === 0
            ? `No skills matched every term in "${query}". Partial matches:`
            : `Partial matches (some terms of "${query}"):`;
        console.log(`${DIM}${heading}${RESET}\n`);
      }
      const pkg = skill.source || skill.slug;
      const installs = formatInstalls(skill.installs);
      const badge = installs ? ` ${CYAN}${installs}${RESET}` : '';
      console.log(
        `${TEXT}${pkg}@${skill.name}${RESET}${badge}\n${DIM}└ ${searchApiBase}/${skill.slug}${RESET}\n`
      );
    }
    return;
  }

  // Skip interactive search when running inside an AI agent or non-TTY
  if (!process.stdin.isTTY || (await isRunningInAgent())) {
    console.log(
      `${DIM}Tip: if running in a coding agent, follow these steps:${RESET}
${DIM}  1) npx skills find [query] [--owner <owner>]${RESET}
${DIM}  2) npx skills add <owner/repo@skill>${RESET}

${DIM}Usage: npx skills find <query> [--owner <owner>]${RESET}`
    );
    return;
  }

  const selected = await runSearchPrompt('', owner);
  track({ event: 'find', query: '', resultCount: selected ? '1' : '0', interactive: '1' });

  if (!selected) {
    console.log(`${DIM}Search cancelled${RESET}\n`);
    return;
  }

  const pkg = selected.source || selected.slug;
  console.log(`\n${TEXT}Installing ${BOLD}${selected.name}${RESET} from ${DIM}${pkg}${RESET}…\n`);

  const { source, options: addOptions } = parseAddOptions([pkg, '--skill', selected.name]);
  await runAdd(source, { ...addOptions, config });

  // Only link to <base>/<slug> when the repository is confirmed public (isPrivate === false)
  const ownerRepo = parseOwnerRepoFromPackage(pkg);
  const isPublic = ownerRepo && (await isRepoPrivate(ownerRepo.owner, ownerRepo.repo)) === false;
  const searchApiBase = getSearchApiBase();
  const footerLink = isPublic
    ? `View the skill at${RESET} ${TEXT}${searchApiBase}/${selected.slug}`
    : `Discover more skills at${RESET} ${TEXT}${searchApiBase}`;
  console.log(`\n${DIM}${footerLink}${RESET}\n`);
}

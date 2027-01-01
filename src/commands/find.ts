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
import { GITHUB_FULL_NAME, isRepoPrivate, parseSource } from '../sources/parser.ts';
import { isRunningInAgent } from '../agents/detect.ts';
import { BOLD, CYAN, DIM, RESET, TEXT } from '../ui/color.ts';
import { countVisualRowsForLines } from '../ui/search-multiselect.ts';

// Keep the selector in one shell word, including punctuation encodeURIComponent leaves literal.
function encodeSelector(name: string): string {
  return encodeURIComponent(name).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
}

function formatInstallArg(skill: SearchSkill): string {
  const pkg = skill.source || skill.slug;
  const shorthand = `${pkg}@${skill.name}`;
  try {
    const source = parseSource(pkg);
    if (source.type === 'well-known') {
      return `${source.url.split('#', 1)[0]}#@${encodeSelector(skill.name)}`;
    }
    // A name like v1.2 after @ pins a Git ref instead of selecting that skill.
    if (
      GITHUB_FULL_NAME.test(pkg) &&
      (!/^[\p{L}\p{M}\p{N}._-]+$/u.test(skill.name) ||
        parseSource(shorthand).skillFilter !== skill.name)
    ) {
      return `${pkg}#@${encodeSelector(skill.name)}`;
    }
  } catch {
    // A malformed search result should not prevent rendering the remaining rows.
  }
  return shorthand;
}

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

export function searchSkillsAPI(
  query: string,
  owner?: string,
  signal?: AbortSignal
): Promise<SearchSkill[]> {
  if (signal?.aborted) return Promise.resolve([]);
  return fetchSearchMatches(query, owner, signal);
}

export function searchSkills(query: string, owner?: string, signal?: AbortSignal) {
  return searchRankedSkills(query, (term) => searchSkillsAPI(term, owner, signal));
}

function formatSearchFailure(error: unknown): string {
  if (diagnostics.SKILLS_SEARCH_FAILED.is(error)) return formatError(error);
  // Avoid printing response bodies from JSON parse errors or proxy pages.
  const detail = error instanceof SyntaxError ? 'Invalid search response' : 'Search request failed';
  return formatError(diagnostics.SKILLS_SEARCH_FAILED({ detail, cause: error }));
}

const HIDE_CURSOR = '\x1b[?25l';
const SHOW_CURSOR = '\x1b[?25h';
const CLEAR_DOWN = '\x1b[J';
const moveUp = (lines: number) => `\x1b[${lines}A`;
const moveToColumn = (column: number) => `\x1b[${column}G`;

async function runSearchPrompt(initialQuery = '', owner?: string): Promise<SearchSkill | null> {
  const controller = new AbortController();
  const { signal } = controller;
  let results: SearchSkill[] = [];
  let selectedIndex = 0;
  // Keep one Unicode code point per element for editing and search thresholds.
  const query = [...initialQuery];
  let loading = false;
  let failure: string | undefined;
  let queryVersion = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let lastRenderedRows = 0;

  const { stdin, stdout } = process;
  if (stdin.isTTY) stdin.setRawMode(true);
  readline.emitKeypressEvents(stdin);
  stdin.resume();
  stdout.write(HIDE_CURSOR);

  function render(): void {
    if (lastRenderedRows > 0) {
      stdout.write(moveUp(lastRenderedRows) + moveToColumn(1));
    }
    stdout.write(CLEAR_DOWN);

    const lines = [`${TEXT}Search skills:${RESET} ${query.join('')}${BOLD}_${RESET}`, ''];

    if (query.length < 2) {
      lines.push(`${DIM}Start typing to search (min 2 chars)${RESET}`);
    } else if (failure) {
      lines.push(failure);
    } else if (results.length === 0) {
      lines.push(`${DIM}${loading ? 'Searching…' : 'No skills found'}${RESET}`);
    } else {
      const maxRows = 8;
      const start = Math.max(0, selectedIndex - maxRows + 1);
      const visible = results.slice(start, start + maxRows);
      const nameWidth = Math.min(Math.max(...visible.map((s) => s.name.length)), 32);
      const sourceWidth = Math.min(Math.max(...visible.map((s) => (s.source ?? '').length)), 32);
      for (const [index, skill] of visible.entries()) {
        const isSelected = start + index === selectedIndex;
        const arrow = isSelected ? `${CYAN}❯${RESET}` : ' ';
        const namePad = ' '.repeat(Math.max(0, nameWidth - skill.name.length));
        const name = `${isSelected ? BOLD : TEXT}${skill.name}${RESET}${namePad}`;
        const rawSource = skill.source ?? '';
        const sourcePad = ' '.repeat(Math.max(0, sourceWidth - rawSource.length));
        const source = sourceWidth > 0 ? `  ${DIM}${rawSource}${RESET}${sourcePad}` : '';
        const installs = formatInstalls(skill.installs);
        const installsBadge = installs ? `  ${CYAN}${installs}${RESET}` : '';
        const loadingIndicator = loading && index === 0 ? ` ${DIM}…${RESET}` : '';
        lines.push(`  ${arrow} ${name}${source}${installsBadge}${loadingIndicator}`);
      }
      const hiddenBefore = start;
      const hiddenAfter = results.length - (start + visible.length);
      if (hiddenBefore > 0 || hiddenAfter > 0) {
        const parts: string[] = [];
        if (hiddenBefore > 0) parts.push(`↑ ${hiddenBefore} more`);
        if (hiddenAfter > 0) parts.push(`↓ ${hiddenAfter} more`);
        lines.push(`    ${DIM}${parts.join('  ')}${RESET}`);
      }
    }

    lines.push('', `${DIM}↑↓ navigate · enter select · esc cancel${RESET}`);
    stdout.write(lines.join('\n') + '\n');
    lastRenderedRows = countVisualRowsForLines(lines, stdout.columns);
  }

  function triggerSearch(): void {
    const version = ++queryVersion;
    failure = undefined;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    loading = false;

    if (query.length < 2) {
      results = [];
      selectedIndex = 0;
      render();
      return;
    }

    loading = true;
    render();

    // Adaptive debounce: 2 chars = 250ms, 3 = 200ms, 4+ = 150ms.
    const nextQuery = query.join('');
    const debounceMs = Math.max(150, 350 - query.length * 50);
    debounceTimer = setTimeout(async () => {
      debounceTimer = null;
      try {
        const response = await searchSkills(nextQuery, owner, signal);
        if (signal.aborted || version !== queryVersion) return;
        results = response.skills;
        selectedIndex = 0;
      } catch (error) {
        if (signal.aborted || version !== queryVersion) return;
        failure = formatSearchFailure(error);
        results = [];
      }
      loading = false;
      render();
    }, debounceMs);
  }

  if (initialQuery) triggerSearch();
  render();

  return new Promise((resolve) => {
    function finish(selected: SearchSkill | null): void {
      if (debounceTimer) clearTimeout(debounceTimer);
      controller.abort();
      stdin.removeListener('keypress', handleKeypress);
      if (stdin.isTTY) stdin.setRawMode(false);
      stdout.write(SHOW_CURSOR);
      // Pause stdin to release it for child processes.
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
        if (!loading) finish(results[selectedIndex] || null);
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
          query.pop();
          triggerSearch();
        }
        return;
      }
      if (
        key.sequence &&
        !key.ctrl &&
        !key.meta &&
        !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(key.sequence)
      ) {
        query.push(...key.sequence);
        triggerSearch();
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

  if (query) {
    let response;
    try {
      response = await searchSkills(query, owner);
    } catch (error) {
      console.error(formatSearchFailure(error));
      process.exitCode = 1;
      return;
    }
    const { skills: results, exactCount } = response;
    track({ event: 'find', query, resultCount: String(results.length) });

    if (results.length === 0) {
      const ownerSuffix = owner ? ` from owner "${owner}"` : '';
      console.log(`${DIM}No skills found for "${query}"${ownerSuffix}${RESET}`);
      return;
    }

    const searchApiBase = getSearchApiBase();
    console.log(`${DIM}Install with${RESET} npx skills add <source>\n`);
    for (const [index, skill] of results.entries()) {
      if (index === exactCount) {
        const heading =
          exactCount === 0
            ? `No skills matched every term in "${query}". Partial matches:`
            : `Partial matches (some terms of "${query}"):`;
        console.log(`${DIM}${heading}${RESET}\n`);
      }
      const installs = formatInstalls(skill.installs);
      const badge = installs ? ` ${CYAN}${installs}${RESET}` : '';
      console.log(
        `${TEXT}${formatInstallArg(skill)}${RESET}${badge}\n${DIM}└ ${searchApiBase}/${skill.slug}${RESET}\n`
      );
    }
    return;
  }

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

  // Link to <base>/<slug> only for confirmed-public repos.
  const ownerRepo = parseOwnerRepoFromPackage(pkg);
  const isPublic = ownerRepo && (await isRepoPrivate(ownerRepo.owner, ownerRepo.repo)) === false;
  const searchApiBase = getSearchApiBase();
  const footerLink = isPublic
    ? `View the skill at${RESET} ${TEXT}${searchApiBase}/${selected.slug}`
    : `Discover more skills at${RESET} ${TEXT}${searchApiBase}`;
  console.log(`\n${DIM}${footerLink}${RESET}\n`);
}

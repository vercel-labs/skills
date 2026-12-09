import * as readline from 'readline';
import type { Diagnostic } from 'nostics';
import { runAdd, parseAddOptions } from './add/add.ts';
import { diagnostics as D, formatError } from '../diagnostics.ts';
import { parseCliArgs } from './args.ts';
import * as search from '../sources/search.ts';
import { track } from '../utils/telemetry.ts';
import { isRepoPrivate } from '../sources/parser.ts';
import { isRunningInAgent } from '../agents/detect.ts';
import { BOLD, CYAN, DIM, RESET, TEXT } from '../ui/color.ts';

function formatInstalls(n: number): string {
  if (!n || n <= 0) return '';
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M installs`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}K installs`;
  return `${n} install${n === 1 ? '' : 's'}`;
}
export type FindOptions = { owner?: string };
export type ParseFindOptionsResult = { query: string; options: FindOptions; errors: Diagnostic[] };
export function parseFindOptions(args: string[]): ParseFindOptionsResult {
  const B = { type: 'boolean' } as const;
  const spec = {
    owner: { type: 'string', value: 'a GitHub owner' },
    'no-config': B,
    'no-telemetry': B,
  } as const;
  const { values, positionals, errors } = parseCliArgs(args, spec);
  const options: FindOptions = {};
  const raw = values.owner?.at(-1);
  if (raw !== undefined) {
    const owner = search.normalizeSearchOwner(raw);
    if (owner) options.owner = owner;
    else
      errors.push(
        D.SKILLS_INVALID_OPTION_VALUE({ option: '--owner', expected: 'a valid GitHub owner' })
      );
  }
  return { query: positionals.join(' '), options, errors };
}
export const searchSkillsAPI = (q: string, owner?: string) =>
  search.fetchSearchMatches(q, owner).catch(() => []);
export const searchSkills = (q: string, owner?: string) =>
  search.searchRankedSkills(q, (t) => searchSkillsAPI(t, owner));
async function runSearchPrompt(initial = '', owner?: string): Promise<search.SearchSkill | null> {
  let results: search.SearchSkill[] = [];
  let [idx, query, loading, rendered] = [0, initial, false, 0];
  let timer: ReturnType<typeof setTimeout> | null = null;
  const { stdin, stdout } = process;
  if (stdin.isTTY) stdin.setRawMode(true);
  (readline.emitKeypressEvents(stdin), stdin.resume(), stdout.write('\x1b[?25l'));
  const render = () => {
    stdout.write(`${rendered > 0 ? `\x1b[${rendered}A\x1b[1G` : ''}\x1b[J`);
    const lines = [`${TEXT}Search skills:${RESET} ${query}${BOLD}_${RESET}`, ''];
    if (query.length < 2) lines.push(`${DIM}Start typing to search (min 2 chars)${RESET}`);
    else if (!results.length)
      lines.push(`${DIM}${loading ? 'Searching…' : 'No skills found'}${RESET}`);
    else
      for (const [i, s] of results.slice(0, 8).entries()) {
        const [sel, inst] = [i === idx, formatInstalls(s.installs)];
        const tail = `${s.source ? ` ${DIM}${s.source}${RESET}` : ''}${inst ? ` ${CYAN}${inst}${RESET}` : ''}${loading && !i ? ` ${DIM}…${RESET}` : ''}`;
        lines.push(
          `  ${sel ? `${BOLD}>${RESET}` : ' '} ${sel ? BOLD : TEXT}${s.name}${RESET}${tail}`
        );
      }
    lines.push('', `${DIM}up/down navigate | enter select | esc cancel${RESET}`);
    stdout.write(lines.join('\n') + '\n');
    rendered = lines.length;
  };
  const trigger = (q: string) => {
    if (timer) clearTimeout(timer);
    [timer, loading] = [null, false];
    if (q.length < 2) return ((results = []), (idx = 0), render());
    ((loading = true), render());
    const run = () =>
      searchSkills(q, owner)
        .then(
          (r) => ([results, idx] = [r.skills, 0]),
          () => (results = [])
        )
        .finally(() => (([loading, timer] = [false, null]), render()));
    timer = setTimeout(run, Math.max(150, 350 - q.length * 50));
  };
  if (initial) trigger(initial);
  render();
  return new Promise((resolve) => {
    const done = (v: search.SearchSkill | null) => {
      stdin.removeListener('keypress', onKey);
      if (stdin.isTTY) stdin.setRawMode(false);
      (stdout.write('\x1b[?25h'), stdin.pause(), resolve(v));
    };
    const onKey = (_: string | undefined, k: readline.Key) => {
      if (!k) return;
      if (k.name === 'escape' || (k.ctrl && k.name === 'c')) return done(null);
      if (k.name === 'return') return done(results[idx] || null);
      if (k.name === 'up') return ((idx = Math.max(0, idx - 1)), render());
      if (k.name === 'down')
        return ((idx = Math.min(Math.max(0, results.length - 1), idx + 1)), render());
      if (k.name === 'backspace')
        return void (query.length && trigger((query = query.slice(0, -1))));
      if (k.sequence?.length === 1 && !k.ctrl && !k.meta && k.sequence >= ' ' && k.sequence <= '~')
        trigger((query += k.sequence));
    };
    stdin.on('keypress', onKey);
  });
}
export async function runFind(args: string[], parsed = parseFindOptions(args)): Promise<void> {
  const log = console.log;
  const { query, options, errors } = parsed;
  const { owner } = options;
  if (errors.length) {
    errors.forEach((e) => console.error(formatError(e)));
    return (
      console.error('Usage: npx skills find <query> [--owner <owner>]'),
      void (process.exitCode = 1)
    );
  }
  if (query) {
    const { skills: results, exactCount } = await searchSkills(query, owner);
    track({ event: 'find', query, resultCount: String(results.length) });
    if (!results.length)
      return log(
        `${DIM}No skills found for "${query}"${owner ? ` from owner "${owner}"` : ''}${RESET}`
      );
    log(`${DIM}Install with${RESET} npx skills add <owner/repo@skill>\n`);
    for (const [i, s] of results.entries()) {
      if (i === exactCount) {
        const msg = exactCount
          ? `Partial matches (some terms of "${query}"):`
          : `No skills matched every term in "${query}". Partial matches:`;
        log(`${DIM}${msg}${RESET}\n`);
      }
      const inst = formatInstalls(s.installs);
      const badge = inst ? ` ${CYAN}${inst}${RESET}` : '';
      log(
        `${TEXT}${s.source || s.slug}@${s.name}${RESET}${badge}\n${DIM}└ https://skills.sh/${s.slug}${RESET}\n`
      );
    }
    return;
  }
  if (!process.stdin.isTTY || (await isRunningInAgent())) {
    const tip = `${DIM}Tip: if running in a coding agent, follow these steps:${RESET}\n${DIM}  1) npx skills find [query] [--owner <owner>]${RESET}\n${DIM}  2) npx skills add <owner/repo@skill>${RESET}\n\n${DIM}Usage: npx skills find <query> [--owner <owner>]${RESET}`;
    return log(tip);
  }
  const sel = await runSearchPrompt('', owner);
  track({ event: 'find', query: '', resultCount: sel ? '1' : '0', interactive: '1' });
  if (!sel) return log(`${DIM}Search cancelled${RESET}\n`);
  const pkg = sel.source || sel.slug;
  log(`\n${TEXT}Installing ${BOLD}${sel.name}${RESET} from ${DIM}${pkg}${RESET}…\n`);
  const { source, options: addOpts } = parseAddOptions([pkg, '--skill', sel.name]);
  await runAdd(source, addOpts);
  const at = pkg.lastIndexOf('@');
  const m = (at > 0 ? pkg.slice(0, at) : pkg).match(/^([^/]+)\/([^/]+)$/);
  const pub = m && (await isRepoPrivate(m[1]!, m[2]!)) === false;
  const link = pub
    ? `View the skill at${RESET} ${TEXT}https://skills.sh/${sel.slug}`
    : `Discover more skills at${RESET} ${TEXT}https://skills.sh`;
  log(`\n${DIM}${link}${RESET}\n`);
}

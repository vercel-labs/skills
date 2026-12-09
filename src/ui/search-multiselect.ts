import { createInterface, emitKeypressEvents, type Key } from 'readline';
import { stripVTControlCharacters } from 'node:util';
import { Writable } from 'stream';
import { pc } from './color.ts';

const silentOutput = new Writable({ write: (_c, _e, cb) => cb() });
const { dim: D, bold: B, underline: UL } = pc;

export interface SearchItem<T> {
  value: T;
  label: string;
  hint?: string;
  group?: string;
  detail?: string;
}
export interface LockedSection<T> {
  title: string;
  items: SearchItem<T>[];
  hiddenCount?: number;
}
export interface SearchMultiselectOptions<T> {
  message: string;
  items: SearchItem<T>[];
  maxVisible?: number;
  initialSelected?: T[];
  required?: boolean;
  lockedSection?: LockedSection<T>;
  searchable?: boolean;
  showDetail?: boolean;
  detailLines?: number;
  showSelectedSummary?: boolean;
  selectGroups?: boolean;
  selectAll?: boolean;
}
export type SearchEntry<T> =
  | { type: 'item'; item: SearchItem<T> }
  | { type: 'group'; group: string; items: SearchItem<T>[]; collapsed: boolean };
export type SelectAllState = 'none' | 'partial' | 'all';

const S = {
  a: pc.green('◆'),
  x: pc.red('■'),
  s: pc.green('◇'),
  on: pc.green('●'),
  off: D('○'),
  b: pc.green('•'),
  bar: D('│'),
  h: D('─'),
};
export const cancelSymbol = Symbol('cancel');
const WIDE =
  '1100-115f,231a-231b,2329-232a,23e9-23ec,23f0,23f3,25fd-25fe,2614-2615,2648-2653,267f,2693,26a1,26aa-26ab,26bd-26be,26c4-26c5,26ce,26d4,26ea,26f2-26f3,26f5,26fa,26fd,2705,270a-270b,2728,274c,274e,2753-2755,2757,2795-2797,27b0,27bf,2b1b-2b1c,2b50,2b55,2e80-303e,3040-a4cf,a960-a97c,ac00-d7a3,f900-faff,fe10-fe19,fe30-fe6f,ff00-ff60,ffe0-ffe6,1f000-1f9ff'
    .split(',')
    .map((r) => r.split('-').map((x) => parseInt(x, 16)));

export function approxStringWidth(plain: string): number {
  let w = 0;
  for (const ch of plain) {
    const c = ch.codePointAt(0)!;
    if (c) w += WIDE.some(([lo, hi]) => c >= lo! && c <= (hi ?? lo!)) ? 2 : 1;
  }
  return w;
}
export const visualRowsForLine = (line: string, cols: number): number =>
  Math.max(1, Math.ceil(approxStringWidth(stripVTControlCharacters(line)) / Math.max(1, cols)));
const colsOr = (c?: number) => (c && c > 0 ? c : process.stdout.columns || 80);
export const countVisualRowsForLines = (lines: string[], cols: number | undefined): number =>
  lines.reduce((sum, l) => sum + visualRowsForLine(l, colsOr(cols)), 0);
const trunc = (text: string, w: number) => {
  let out = '';
  for (const ch of text) {
    if (approxStringWidth(out + ch) > w) break;
    out += ch;
  }
  return out;
};
export function formatDetailLines(
  detail: string | undefined,
  width: number,
  maxLines: number
): string[] {
  const w = Math.max(1, width),
    lines: string[] = [];
  let rem = detail?.replace(/\s+/g, ' ').trim() ?? '';
  while (rem && lines.length < maxLines) {
    if (approxStringWidth(rem) <= w) (lines.push(rem), (rem = ''));
    else {
      const cand = trunc(rem, w),
        brk = cand.lastIndexOf(' ');
      lines.push(brk > 0 ? cand.slice(0, brk).trimEnd() : cand);
      rem = rem.slice(brk > 0 ? brk : cand.length).trimStart();
    }
  }
  if (rem && lines.length)
    lines[lines.length - 1] = `${trunc(lines.at(-1)!, Math.max(0, w - 1)).trimEnd()}…`;
  while (lines.length < maxLines) lines.push('');
  return lines;
}
export function buildSearchEntries<T>(
  items: SearchItem<T>[],
  selectGroups: boolean,
  collapsed: ReadonlySet<string> = new Set()
): SearchEntry<T>[] {
  if (!selectGroups) return items.map((item) => ({ type: 'item', item }));
  const out: SearchEntry<T>[] = [];
  for (let i = 0; i < items.length;) {
    const item = items[i]!;
    if (!item.group) (out.push({ type: 'item', item }), i++);
    else {
      const g: SearchItem<T>[] = [];
      while (i < items.length && items[i]!.group === item.group) g.push(items[i++]!);
      const c = collapsed.has(item.group);
      out.push({ type: 'group', group: item.group, items: g, collapsed: c });
      if (!c) out.push(...g.map((x) => ({ type: 'item' as const, item: x })));
    }
  }
  return out;
}
export const getSelectAllState = <T>(
  sel: ReadonlySet<T>,
  items: SearchItem<T>[]
): SelectAllState => {
  const n = items.filter((i) => sel.has(i.value)).length;
  return n === 0 ? 'none' : n === items.length ? 'all' : 'partial';
};
export function toggleAllItems<T>(sel: Set<T>, items: SearchItem<T>[]): void {
  const clr = getSelectAllState(sel, items) === 'all';
  for (const i of items) clr ? sel.delete(i.value) : sel.add(i.value);
}
export function toggleSearchEntry<T>(sel: Set<T>, e: SearchEntry<T> | undefined): void {
  if (e?.type === 'group') toggleAllItems(sel, e.items);
  else if (e?.type === 'item')
    sel.has(e.item.value) ? sel.delete(e.item.value) : sel.add(e.item.value);
}

const radio = (s: SelectAllState) =>
  s === 'all' ? S.on : s === 'partial' ? pc.yellow('◐') : S.off;
const bar = (t = '') => (t ? `${S.bar}  ${t}` : S.bar);
const dbar = (t: string) => bar(D(t));

export async function searchMultiselect<T>(o: SearchMultiselectOptions<T>): Promise<T[] | symbol> {
  const { message, items, lockedSection: lk } = o;
  const srch = o.searchable ?? true,
    sg = o.selectGroups ?? false,
    sa = o.selectAll ?? false;

  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: silentOutput, terminal: false });
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    emitKeypressEvents(process.stdin, rl);

    let q = '',
      cur = 0,
      lastH = 0,
      done = false;
    const sel = new Set<T>(o.initialSelected ?? []),
      col = new Set<string>();
    const lkVals = lk?.items.map((i) => i.value) ?? [];
    const hit = (i: SearchItem<T>, s: string) =>
      !s ||
      i.label.toLowerCase().includes(s.toLowerCase()) ||
      String(i.value).toLowerCase().includes(s.toLowerCase());
    const getFilt = () => items.filter((i) => hit(i, q));
    const selLabels = () => [
      ...(lk?.items.map((i) => i.label) ?? []),
      ...items.filter((i) => sel.has(i.value)).map((i) => i.label),
    ];

    const render = (st: 'active' | 'submit' | 'cancel' = 'active'): void => {
      const lines = [`${st === 'active' ? S.a : st === 'cancel' ? S.x : S.s}  ${B(message)}`];
      if (st === 'active') {
        const filt = getFilt(),
          ents = buildSearchEntries(filt, sg, col);
        const hasAll = sa && items.length > 0,
          ec = cur - (hasAll ? 1 : 0);
        if (lk?.items.length) {
          const h2 = S.h + S.h;
          lines.push(
            bar(),
            bar(`${h2} ${B(lk.title)} ${D('── always included')} ${S.h.repeat(12)}`),
            ...lk.items.map((i) => bar(`  ${S.b} ${B(i.label)}`)),
            ...(lk.hiddenCount ? [bar(`  ${D(`…and ${lk.hiddenCount} more`)}`)] : []),
            bar(),
            bar(`${h2} ${B('Additional agents')} ${S.h.repeat(29)}`)
          );
        }
        if (srch)
          lines.push(
            bar(`${D('Search:')} ${q}${pc.inverse(' ')}`),
            dbar('↑↓ move, space select, ctrl+a select all, enter confirm'),
            bar()
          );
        if (hasAll) {
          const n = items.filter((i) => sel.has(i.value)).length;
          const lbl = cur === 0 ? UL(B('Select All')) : B('Select All');
          lines.push(
            `${S.bar} ${cur === 0 ? pc.cyan('❯') : ' '} ${radio(getSelectAllState(sel, items))} ${lbl} ${D(`(${n}/${items.length})`)}`,
            `${S.bar}   ${S.h.repeat(36)}`
          );
        }

        const cols = colsOr(),
          dLines = o.detailLines ?? 2;
        const buildFooter = (incD: boolean, incS: boolean): string[] => {
          const out: string[] = [];
          if (incD) {
            const e = ents[ec];
            const d =
              hasAll && cur === 0
                ? `Select or clear all ${items.length} skills.`
                : e?.type === 'group'
                  ? `Select all ${e.items.length} skills in ${e.group}.`
                  : e?.item.detail;
            out.push(
              bar(),
              dbar('Description'),
              ...formatDetailLines(d, Math.max(1, cols - 5), dLines).map(dbar)
            );
          }
          if (incS) {
            const ls = selLabels();
            const sum =
              ls.length <= 3
                ? ls.join(', ')
                : `${ls.slice(0, 3).join(', ')} +${ls.length - 3} more`;
            out.push(
              bar(),
              ls.length ? bar(`${pc.green('Selected:')} ${sum}`) : dbar('Selected: (none)')
            );
          }
          if (!srch)
            out.push(bar(), dbar('↑↓ move, ←→ collapse/expand, space select, enter confirm'));
          return [...out, D('└')];
        };
        const buildItems = (lim: number): string[] => {
          if (!filt.length) {
            const lm = q ? lk?.items.filter((i) => hit(i, q)) : undefined;
            return [
              dbar(
                lm?.length
                  ? `Already included: ${lm.map((i) => i.label).join(', ')}`
                  : 'No matches found'
              ),
            ];
          }
          const st0 = Math.max(0, Math.min(ec - Math.floor(lim / 2), ents.length - lim));
          const end = Math.min(ents.length, st0 + lim);
          const rows = ents.slice(st0, end).map((e, idx) => {
            const isC = st0 + idx === ec,
              pfx = isC ? pc.cyan('❯') : ' ';
            if (e.type === 'group') {
              const lbl = isC ? UL(B(e.group)) : B(e.group);
              return `${S.bar} ${pfx} ${D(e.collapsed ? '▸' : '▾')} ${radio(getSelectAllState(sel, e.items))} ${lbl}`;
            }
            const { item } = e,
              grp = sg && item.group ? filt.filter((i) => i.group === item.group) : [];
            const tree = grp.length ? `${D(grp.at(-1) === item ? '└─' : '├─')} ` : '';
            const hint = item.hint ? D(` (${item.hint})`) : '';
            return `${S.bar} ${pfx} ${tree}${sel.has(item.value) ? S.on : S.off} ${isC ? UL(item.label) : item.label}${hint}`;
          });
          const after = ents.length - end;
          const more = [...(st0 ? [`↑ ${st0} more`] : []), ...(after ? [`↓ ${after} more`] : [])];
          return more.length ? [...rows, dbar(more.join('  '))] : rows;
        };

        const maxRows = process.stdout.rows > 0 ? Math.max(1, process.stdout.rows - 1) : undefined;
        const fit = (incD: boolean, incS: boolean) => {
          const footer = buildFooter(incD, incS);
          for (let lim = Math.max(1, o.maxVisible ?? 8); ; lim--) {
            const itemLines = buildItems(lim);
            const rows = countVisualRowsForLines([...lines, ...itemLines, ...footer], cols);
            if (!maxRows || rows <= maxRows || lim <= 1) return { itemLines, footer, rows };
          }
        };
        let incD = o.showDetail ?? false,
          incS = o.showSelectedSummary ?? true;
        let f = fit(incD, incS);
        if (maxRows && f.rows > maxRows && incD) f = fit((incD = false), incS);
        if (maxRows && f.rows > maxRows && incS) f = fit(incD, (incS = false));
        lines.push(...f.itemLines, ...f.footer);
      } else {
        lines.push(
          st === 'submit' ? dbar(selLabels().join(', ')) : bar(pc.strikethrough(D('Cancelled')))
        );
      }
      process.stdout.write((lastH > 0 ? `\x1b[${lastH}A\x1b[J` : '') + lines.join('\n') + '\n');
      lastH = countVisualRowsForLines(lines, process.stdout.columns);
    };

    const finish = (st: 'submit' | 'cancel', val: T[] | symbol): void => {
      if (done) return;
      done = true;
      render(st);
      rl.removeListener('close', cancel);
      process.stdin.removeListener('keypress', onKey);
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
      rl.close();
      resolve(val);
    };
    const cancel = () => finish('cancel', cancelSymbol);

    const onKey = (_str: string, key: Key): void => {
      if (!key) return;
      const ents = buildSearchEntries(getFilt(), sg, col),
        off = sa && items.length > 0 ? 1 : 0;
      const entry = ents[cur - off],
        k = key.name;
      if (k === 'return')
        return !o.required || sel.size > 0 || lkVals.length > 0
          ? finish('submit', [...lkVals, ...sel])
          : undefined;
      if (k === 'escape' || (key.ctrl && k === 'c')) return cancel();
      if (k === 'up' || k === 'down')
        cur = k === 'up' ? Math.max(0, cur - 1) : Math.min(ents.length + off - 1, cur + 1);
      else if (sg && k === 'right') {
        if (entry?.type !== 'group' || !entry.collapsed) return;
        col.delete(entry.group);
      } else if (sg && k === 'left') {
        const g = entry?.type === 'group' ? entry.group : entry?.item.group;
        if (!g) return;
        col.add(g);
        cur =
          buildSearchEntries(getFilt(), sg, col).findIndex(
            (e) => e.type === 'group' && e.group === g
          ) + off;
      } else if (k === 'space')
        off && cur === 0 ? toggleAllItems(sel, items) : toggleSearchEntry(sel, entry);
      else if (key.ctrl && k === 'a') toggleAllItems(sel, getFilt());
      else if (k === 'backspace') ((q = q.slice(0, -1)), (cur = 0));
      else if (srch && key.sequence && !key.ctrl && !key.meta && key.sequence.length === 1)
        ((q += key.sequence), (cur = 0));
      else return;
      render();
    };

    process.stdin.on('keypress', onKey);
    rl.on('close', cancel);
    if (process.stdin.readableEnded || process.stdin.destroyed) return cancel();
    render();
  });
}

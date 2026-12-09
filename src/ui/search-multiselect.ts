import { createInterface, emitKeypressEvents, type Key } from 'readline';
import { stripVTControlCharacters } from 'node:util';
import { Writable } from 'stream';
import { pc } from './color.ts';

// Silent writable stream to prevent readline from echoing input
const silentOutput = new Writable({
  write(_chunk, _encoding, callback) {
    callback();
  },
});

const { dim, bold, underline } = pc;

export interface SearchItem<T> {
  value: T;
  label: string;
  hint?: string;
  /** Optional group heading shown before this item. */
  group?: string;
  /** Optional detail rendered in a fixed pane for the highlighted item. */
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
  /** If true, require at least one item to be selected before submitting. */
  required?: boolean;
  /** Locked section shown above the searchable list — items are always selected and can't be toggled. */
  lockedSection?: LockedSection<T>;
  /** Whether to render a search input and accept text input. Defaults to true. */
  searchable?: boolean;
  /** Whether to render a fixed-height detail pane for the highlighted item. */
  showDetail?: boolean;
  /** Number of rows reserved for the detail pane. Defaults to two. */
  detailLines?: number;
  /** Whether to display the selected-item summary. Defaults to true. */
  showSelectedSummary?: boolean;
  /** Whether group headings are selectable and toggle every item in the group. */
  selectGroups?: boolean;
  /** Whether to show a distinct Select All row above the selectable items. */
  selectAll?: boolean;
}

export type SearchEntry<T> =
  | { type: 'item'; item: SearchItem<T> }
  | { type: 'group'; group: string; items: SearchItem<T>[]; collapsed: boolean };

export type SelectAllState = 'none' | 'partial' | 'all';

const SYMBOLS = {
  active: pc.green('◆'),
  cancel: pc.red('■'),
  submit: pc.green('◇'),
  selected: pc.green('●'),
  unselected: dim('○'),
  bullet: pc.green('•'),
  bar: dim('│'),
  horizontal: dim('─'),
};

export const cancelSymbol = Symbol('cancel');

// Common East Asian / emoji Unicode code point ranges rendered as 2 terminal cells.
const DOUBLE_WIDTH_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x1100, 0x115f],
  [0x231a, 0x231b],
  [0x2329, 0x232a],
  [0x23e9, 0x23ec],
  [0x23f0, 0x23f0],
  [0x23f3, 0x23f3],
  [0x25fd, 0x25fe],
  [0x2614, 0x2615],
  [0x2648, 0x2653],
  [0x267f, 0x267f],
  [0x2693, 0x2693],
  [0x26a1, 0x26a1],
  [0x26aa, 0x26ab],
  [0x26bd, 0x26be],
  [0x26c4, 0x26c5],
  [0x26ce, 0x26ce],
  [0x26d4, 0x26d4],
  [0x26ea, 0x26ea],
  [0x26f2, 0x26f3],
  [0x26f5, 0x26f5],
  [0x26fa, 0x26fa],
  [0x26fd, 0x26fd],
  [0x2705, 0x2705],
  [0x270a, 0x270b],
  [0x2728, 0x2728],
  [0x274c, 0x274c],
  [0x274e, 0x274e],
  [0x2753, 0x2755],
  [0x2757, 0x2757],
  [0x2795, 0x2797],
  [0x27b0, 0x27b0],
  [0x27bf, 0x27bf],
  [0x2b1b, 0x2b1c],
  [0x2b50, 0x2b50],
  [0x2b55, 0x2b55],
  [0x2e80, 0x303e],
  [0x3040, 0xa4cf],
  [0xa960, 0xa97c],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x1f000, 0x1f9ff],
];

/**
 * Approximate terminal display width (cells) for a string with no ANSI sequences.
 * Matches common East Asian / emoji double-width behavior used by modern terminals.
 */
export function approxStringWidth(plain: string): number {
  let width = 0;
  for (const char of plain) {
    const codePoint = char.codePointAt(0);
    if (!codePoint) continue;
    const isWide = DOUBLE_WIDTH_RANGES.some(
      ([start, end]) => codePoint >= start && codePoint <= end
    );
    width += isWide ? 2 : 1;
  }
  return width;
}

/** How many physical terminal rows one logical line occupies after soft-wrapping. */
export function visualRowsForLine(line: string, columns: number): number {
  const safeCols = Math.max(1, columns);
  const plainWidth = approxStringWidth(stripVTControlCharacters(line));
  return Math.max(1, Math.ceil(plainWidth / safeCols));
}

function getTerminalColumns(columns?: number): number {
  return columns && columns > 0 ? columns : process.stdout.columns || 80;
}

/** Total physical rows for a block of logical lines (used to erase/redraw TUI output). */
export function countVisualRowsForLines(lines: string[], columns: number | undefined): number {
  const effectiveColumns = getTerminalColumns(columns);
  return lines.reduce((sum, line) => sum + visualRowsForLine(line, effectiveColumns), 0);
}

function truncateToWidth(text: string, maxWidth: number): string {
  let result = '';
  for (const char of text) {
    if (approxStringWidth(result + char) > maxWidth) break;
    result += char;
  }
  return result;
}

/**
 * Wrap description text into a fixed number of terminal-width-safe lines.
 * Empty lines are appended so changing the highlighted item never changes the
 * prompt's logical height.
 */
export function formatDetailLines(
  detail: string | undefined,
  width: number,
  maxLines: number
): string[] {
  const safeWidth = Math.max(1, width);
  const lines: string[] = [];
  let remaining = detail?.replace(/\s+/g, ' ').trim() ?? '';

  while (remaining && lines.length < maxLines) {
    if (approxStringWidth(remaining) <= safeWidth) {
      lines.push(remaining);
      remaining = '';
    } else {
      const candidate = truncateToWidth(remaining, safeWidth);
      const breakIndex = candidate.lastIndexOf(' ');
      if (breakIndex > 0) {
        lines.push(candidate.slice(0, breakIndex).trimEnd());
        remaining = remaining.slice(breakIndex).trimStart();
      } else {
        lines.push(candidate);
        remaining = remaining.slice(candidate.length).trimStart();
      }
    }
  }

  if (remaining && lines.length > 0) {
    const lastLine = lines[lines.length - 1]!;
    lines[lines.length - 1] = `${truncateToWidth(lastLine, Math.max(0, safeWidth - 1)).trimEnd()}…`;
  }

  while (lines.length < maxLines) {
    lines.push('');
  }
  return lines;
}

/** Build the navigable rows for a prompt, including selectable group headings. */
export function buildSearchEntries<T>(
  items: SearchItem<T>[],
  selectGroups: boolean,
  collapsedGroups: ReadonlySet<string> = new Set()
): SearchEntry<T>[] {
  if (!selectGroups) {
    return items.map((item) => ({ type: 'item', item }));
  }

  const entries: SearchEntry<T>[] = [];
  let index = 0;
  while (index < items.length) {
    const item = items[index]!;
    if (!item.group) {
      entries.push({ type: 'item', item });
      index++;
      continue;
    }

    const groupName = item.group;
    const groupItems: SearchItem<T>[] = [];
    while (index < items.length && items[index]!.group === groupName) {
      groupItems.push(items[index]!);
      index++;
    }

    const collapsed = collapsedGroups.has(groupName);
    entries.push({ type: 'group', group: groupName, items: groupItems, collapsed });
    if (!collapsed) {
      for (const groupItem of groupItems) {
        entries.push({ type: 'item', item: groupItem });
      }
    }
  }
  return entries;
}

/** Return the aggregate selection state represented by a Select All row. */
export function getSelectAllState<T>(
  selected: ReadonlySet<T>,
  items: SearchItem<T>[]
): SelectAllState {
  const selectedCount = items.filter((item) => selected.has(item.value)).length;
  if (selectedCount === 0) return 'none';
  return selectedCount === items.length ? 'all' : 'partial';
}

/** Select every item unless they are all selected, in which case clear them all. */
export function toggleAllItems<T>(selected: Set<T>, items: SearchItem<T>[]): void {
  const shouldClear = getSelectAllState(selected, items) === 'all';
  for (const item of items) {
    if (shouldClear) {
      selected.delete(item.value);
    } else {
      selected.add(item.value);
    }
  }
}

/** Toggle one item, or every item represented by a selectable group heading. */
export function toggleSearchEntry<T>(selected: Set<T>, entry: SearchEntry<T> | undefined): void {
  if (!entry) return;
  if (entry.type === 'group') {
    toggleAllItems(selected, entry.items);
  } else if (selected.has(entry.item.value)) {
    selected.delete(entry.item.value);
  } else {
    selected.add(entry.item.value);
  }
}

function renderRadio(state: SelectAllState): string {
  if (state === 'all') return SYMBOLS.selected;
  if (state === 'partial') return pc.yellow('◐');
  return SYMBOLS.unselected;
}

const railLine = (text = '') => (text ? `${SYMBOLS.bar}  ${text}` : SYMBOLS.bar);
const dimBar = (text: string) => railLine(dim(text));

/**
 * Interactive search multiselect prompt.
 * Allows users to filter a long list by typing and select multiple items.
 * Optionally supports a "locked" section that displays always-selected items.
 */
export async function searchMultiselect<T>(
  options: SearchMultiselectOptions<T>
): Promise<T[] | symbol> {
  const { message, items, lockedSection } = options;
  const searchable = options.searchable ?? true;
  const selectGroups = options.selectGroups ?? false;
  const selectAll = options.selectAll ?? false;

  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: silentOutput, terminal: false });

    // Enable raw mode for keypress detection
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
    }
    emitKeypressEvents(process.stdin, rl);

    let query = '';
    let cursor = 0;
    let lastRenderHeight = 0;
    let settled = false;
    const selected = new Set<T>(options.initialSelected ?? []);
    const collapsedGroups = new Set<string>();

    // Locked items are always included in the result
    const lockedValues = lockedSection ? lockedSection.items.map((item) => item.value) : [];

    const matchesQuery = (item: SearchItem<T>, text: string): boolean =>
      !text ||
      item.label.toLowerCase().includes(text.toLowerCase()) ||
      String(item.value).toLowerCase().includes(text.toLowerCase());

    const getFilteredItems = () => items.filter((item) => matchesQuery(item, query));

    const getSelectedLabels = (): string[] => [
      ...(lockedSection?.items.map((item) => item.label) ?? []),
      ...items.filter((item) => selected.has(item.value)).map((item) => item.label),
    ];

    const render = (state: 'active' | 'submit' | 'cancel' = 'active'): void => {
      const icon =
        state === 'active' ? SYMBOLS.active : state === 'cancel' ? SYMBOLS.cancel : SYMBOLS.submit;
      const lines = [`${icon}  ${bold(message)}`];

      if (state === 'active') {
        const filtered = getFilteredItems();
        const entries = buildSearchEntries(filtered, selectGroups, collapsedGroups);
        const hasSelectAll = selectAll && items.length > 0;
        const entryCursor = cursor - (hasSelectAll ? 1 : 0);

        // Locked section (e.g. universal agents)
        if (lockedSection && lockedSection.items.length > 0) {
          const rulePrefix = SYMBOLS.horizontal + SYMBOLS.horizontal;
          lines.push(
            railLine(),
            railLine(
              `${rulePrefix} ${bold(lockedSection.title)} ${dim('── always included')} ${SYMBOLS.horizontal.repeat(12)}`
            ),
            ...lockedSection.items.map((item) =>
              railLine(`  ${SYMBOLS.bullet} ${bold(item.label)}`)
            ),
            ...(lockedSection.hiddenCount
              ? [railLine(`  ${dim(`…and ${lockedSection.hiddenCount} more`)}`)]
              : []),
            railLine(),
            railLine(`${rulePrefix} ${bold('Additional agents')} ${SYMBOLS.horizontal.repeat(29)}`)
          );
        }

        if (searchable) {
          lines.push(
            railLine(`${dim('Search:')} ${query}${pc.inverse(' ')}`),
            dimBar('↑↓ move, space select, ctrl+a select all, enter confirm'),
            railLine()
          );
        }

        if (hasSelectAll) {
          const selectedCount = items.filter((item) => selected.has(item.value)).length;
          const label = cursor === 0 ? underline(bold('Select All')) : bold('Select All');
          const prefix = cursor === 0 ? pc.cyan('❯') : ' ';
          lines.push(
            `${SYMBOLS.bar} ${prefix} ${renderRadio(getSelectAllState(selected, items))} ${label} ${dim(`(${selectedCount}/${items.length})`)}`,
            `${SYMBOLS.bar}   ${SYMBOLS.horizontal.repeat(36)}`
          );
        }

        const columns = getTerminalColumns();
        const detailLinesCount = options.detailLines ?? 2;

        const buildFooter = (includeDetail: boolean, includeSelectedSummary: boolean): string[] => {
          const footerLines: string[] = [];

          if (includeDetail) {
            const highlightedEntry = entries[entryCursor];
            const detailText =
              hasSelectAll && cursor === 0
                ? `Select or clear all ${items.length} skills.`
                : highlightedEntry?.type === 'group'
                  ? `Select all ${highlightedEntry.items.length} skills in ${highlightedEntry.group}.`
                  : highlightedEntry?.item.detail;
            // Keep a small margin for the left rail and terminal wrapping behavior.
            const detailWidth = Math.max(1, columns - 5);
            footerLines.push(
              railLine(),
              dimBar('Description'),
              ...formatDetailLines(detailText, detailWidth, detailLinesCount).map(dimBar)
            );
          }

          if (includeSelectedSummary) {
            const labels = getSelectedLabels();
            const summary =
              labels.length <= 3
                ? labels.join(', ')
                : `${labels.slice(0, 3).join(', ')} +${labels.length - 3} more`;
            footerLines.push(
              railLine(),
              labels.length > 0
                ? railLine(`${pc.green('Selected:')} ${summary}`)
                : dimBar('Selected: (none)')
            );
          }

          if (!searchable) {
            footerLines.push(
              railLine(),
              dimBar('↑↓ move, ←→ collapse/expand, space select, enter confirm')
            );
          }

          footerLines.push(dim('└'));
          return footerLines;
        };

        const buildItemLines = (maxItems: number): string[] => {
          if (filtered.length === 0) {
            const lockedMatches = query
              ? lockedSection?.items.filter((item) => matchesQuery(item, query))
              : undefined;
            return [
              dimBar(
                lockedMatches?.length
                  ? `Already included: ${lockedMatches.map((item) => item.label).join(', ')}`
                  : 'No matches found'
              ),
            ];
          }

          const startIndex = Math.max(
            0,
            Math.min(entryCursor - Math.floor(maxItems / 2), entries.length - maxItems)
          );
          const endIndex = Math.min(entries.length, startIndex + maxItems);

          const rows = entries.slice(startIndex, endIndex).map((entry, offset) => {
            const isCursor = startIndex + offset === entryCursor;
            const cursorPrefix = isCursor ? pc.cyan('❯') : ' ';

            if (entry.type === 'group') {
              const label = isCursor ? underline(bold(entry.group)) : bold(entry.group);
              const chevron = dim(entry.collapsed ? '▸' : '▾');
              return `${SYMBOLS.bar} ${cursorPrefix} ${chevron} ${renderRadio(getSelectAllState(selected, entry.items))} ${label}`;
            }

            const { item } = entry;
            const groupItems =
              selectGroups && item.group
                ? filtered.filter((candidate) => candidate.group === item.group)
                : [];
            const treePrefix =
              groupItems.length > 0
                ? `${dim(groupItems[groupItems.length - 1] === item ? '└─' : '├─')} `
                : '';
            const hint = item.hint ? dim(` (${item.hint})`) : '';
            const radio = selected.has(item.value) ? SYMBOLS.selected : SYMBOLS.unselected;
            const label = isCursor ? underline(item.label) : item.label;
            return `${SYMBOLS.bar} ${cursorPrefix} ${treePrefix}${radio} ${label}${hint}`;
          });

          const hiddenAfter = entries.length - endIndex;
          const scrollHints = [
            ...(startIndex > 0 ? [`↑ ${startIndex} more`] : []),
            ...(hiddenAfter > 0 ? [`↓ ${hiddenAfter} more`] : []),
          ];
          return scrollHints.length > 0 ? [...rows, dimBar(scrollHints.join('  '))] : rows;
        };

        const maxFrameRows =
          process.stdout.rows > 0 ? Math.max(1, process.stdout.rows - 1) : undefined;

        const fitToTerminal = (includeDetail: boolean, includeSelectedSummary: boolean) => {
          const footer = buildFooter(includeDetail, includeSelectedSummary);
          for (let maxItems = Math.max(1, options.maxVisible ?? 8); ; maxItems--) {
            const itemLines = buildItemLines(maxItems);
            const frameRows = countVisualRowsForLines([...lines, ...itemLines, ...footer], columns);
            if (!maxFrameRows || frameRows <= maxFrameRows || maxItems <= 1) {
              return { itemLines, footer, frameRows };
            }
          }
        };

        // On very short terminals, preserve controls and selectable rows before
        // optional context panes. The detail returns automatically when space grows.
        let includeDetail = options.showDetail ?? false;
        let includeSelectedSummary = options.showSelectedSummary ?? true;
        let fitted = fitToTerminal(includeDetail, includeSelectedSummary);
        if (maxFrameRows && fitted.frameRows > maxFrameRows && includeDetail) {
          includeDetail = false;
          fitted = fitToTerminal(includeDetail, includeSelectedSummary);
        }
        if (maxFrameRows && fitted.frameRows > maxFrameRows && includeSelectedSummary) {
          includeSelectedSummary = false;
          fitted = fitToTerminal(includeDetail, includeSelectedSummary);
        }

        lines.push(...fitted.itemLines, ...fitted.footer);
      } else if (state === 'submit') {
        lines.push(dimBar(getSelectedLabels().join(', ')));
      } else {
        lines.push(railLine(pc.strikethrough(dim('Cancelled'))));
      }

      // Write the clear sequence and next frame together. Clearing individual rows first
      // makes larger prompts visibly flash between redraws in some terminals.
      const clearPreviousFrame = lastRenderHeight > 0 ? `\x1b[${lastRenderHeight}A\x1b[J` : '';
      process.stdout.write(clearPreviousFrame + lines.join('\n') + '\n');
      // Use wrapped row count: logical lines can span multiple terminal rows when hints
      // or labels exceed column width. Using lines.length alone under-counts and fails to
      // clear the full previous frame, causing the prompt to re-print stale rows on redraw.
      lastRenderHeight = countVisualRowsForLines(lines, process.stdout.columns);
    };

    const finish = (state: 'submit' | 'cancel', result: T[] | symbol): void => {
      if (settled) return;
      settled = true;
      render(state);
      rl.removeListener('close', cancel);
      process.stdin.removeListener('keypress', handleKeypress);
      if (process.stdin.isTTY) {
        process.stdin.setRawMode(false);
      }
      rl.close();
      resolve(result);
    };

    // Treat end of input as a cancel. Without this, a non-TTY stdin (CI,
    // piped input) that reaches EOF leaves the promise pending forever and
    // the process exits 0 as if the prompt had succeeded.
    const cancel = () => finish('cancel', cancelSymbol);

    const handleKeypress = (_str: string, key: Key): void => {
      if (!key) return;
      const entries = buildSearchEntries(getFilteredItems(), selectGroups, collapsedGroups);
      const entryOffset = selectAll && items.length > 0 ? 1 : 0;
      const currentEntry = entries[cursor - entryOffset];
      const keyName = key.name;

      if (keyName === 'return') {
        if (options.required && selected.size === 0 && lockedValues.length === 0) return;
        finish('submit', [...lockedValues, ...selected]);
        return;
      }

      if (keyName === 'escape' || (key.ctrl && keyName === 'c')) {
        cancel();
        return;
      }

      if (keyName === 'up') {
        cursor = Math.max(0, cursor - 1);
      } else if (keyName === 'down') {
        cursor = Math.min(entries.length + entryOffset - 1, cursor + 1);
      } else if (selectGroups && keyName === 'right') {
        if (currentEntry?.type !== 'group' || !currentEntry.collapsed) return;
        collapsedGroups.delete(currentEntry.group);
      } else if (selectGroups && keyName === 'left') {
        const groupName =
          currentEntry?.type === 'group' ? currentEntry.group : currentEntry?.item.group;
        if (!groupName) return;
        collapsedGroups.add(groupName);
        const updatedEntries = buildSearchEntries(
          getFilteredItems(),
          selectGroups,
          collapsedGroups
        );
        cursor =
          updatedEntries.findIndex((entry) => entry.type === 'group' && entry.group === groupName) +
          entryOffset;
      } else if (keyName === 'space') {
        if (entryOffset > 0 && cursor === 0) {
          toggleAllItems(selected, items);
        } else {
          toggleSearchEntry(selected, currentEntry);
        }
      } else if (key.ctrl && keyName === 'a') {
        toggleAllItems(selected, getFilteredItems());
      } else if (keyName === 'backspace') {
        query = query.slice(0, -1);
        cursor = 0;
      } else if (
        searchable &&
        key.sequence &&
        !key.ctrl &&
        !key.meta &&
        key.sequence.length === 1
      ) {
        query += key.sequence;
        cursor = 0;
      } else {
        return;
      }

      render();
    };

    process.stdin.on('keypress', handleKeypress);
    rl.on('close', cancel);

    // stdin may have already reached EOF before this prompt attached (an
    // earlier readline consumer, such as a spinner, reads the stream), in
    // which case the interface above never emits 'close'.
    if (process.stdin.readableEnded || process.stdin.destroyed) {
      cancel();
      return;
    }

    render();
  });
}

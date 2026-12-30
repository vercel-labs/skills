import * as readline from 'readline';
import { stripVTControlCharacters } from 'node:util';
import { Writable } from 'stream';
import { pc } from './color.ts';
import { formatList } from './format.ts';

const silentOutput = new Writable({
  write(_chunk, _encoding, callback) {
    callback();
  },
});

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
  /** Always-selected locked items shown above the searchable list. */
  lockedSection?: LockedSection<T>;
  /** @default true */
  searchable?: boolean;
  showDetail?: boolean;
  /** @default 2 */
  detailLines?: number;
  /** @default true */
  showSelectedSummary?: boolean;
  selectGroups?: boolean;
  selectAll?: boolean;
}

export type SearchEntry<T> =
  | { type: 'item'; item: SearchItem<T> }
  | { type: 'group'; group: string; items: SearchItem<T>[]; collapsed: boolean };

const S_STEP_ACTIVE = pc.cyan('◆');
const S_STEP_CANCEL = pc.red('■');
const S_STEP_SUBMIT = pc.green('◇');
const S_RADIO_ACTIVE = pc.green('●');
const S_RADIO_INACTIVE = pc.dim('○');
const S_BAR = pc.dim('│');
const S_BAR_ACTIVE = pc.cyan('│');
const S_BAR_END_ACTIVE = pc.cyan('└');
const S_BAR_H = pc.dim('─');

export const cancelSymbol = Symbol('cancel');

/** Approximate terminal cell width for plain text (handles East Asian / emoji double-width). */
export function approxStringWidth(plain: string): number {
  let width = 0;
  for (const ch of plain) {
    const code = ch.codePointAt(0)!;
    // Combining diacritics share the preceding cell, including at a wrap boundary.
    if (code === 0 || (code >= 0x0300 && code <= 0x036f)) continue;
    const wide =
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x231a && code <= 0x231b) ||
      (code >= 0x2329 && code <= 0x232a) ||
      (code >= 0x23e9 && code <= 0x23ec) ||
      code === 0x23f0 ||
      code === 0x23f3 ||
      (code >= 0x25fd && code <= 0x25fe) ||
      (code >= 0x2614 && code <= 0x2615) ||
      (code >= 0x2648 && code <= 0x2653) ||
      (code >= 0x267f && code <= 0x267f) ||
      (code >= 0x2693 && code <= 0x2693) ||
      (code >= 0x26a1 && code <= 0x26a1) ||
      (code >= 0x26aa && code <= 0x26ab) ||
      (code >= 0x26bd && code <= 0x26be) ||
      (code >= 0x26c4 && code <= 0x26c5) ||
      (code >= 0x26ce && code <= 0x26ce) ||
      (code >= 0x26d4 && code <= 0x26d4) ||
      (code >= 0x26ea && code <= 0x26ea) ||
      (code >= 0x26f2 && code <= 0x26f3) ||
      (code >= 0x26f5 && code <= 0x26f5) ||
      (code >= 0x26fa && code <= 0x26fa) ||
      (code >= 0x26fd && code <= 0x26fd) ||
      (code >= 0x2705 && code <= 0x2705) ||
      (code >= 0x270a && code <= 0x270b) ||
      (code >= 0x2728 && code <= 0x2728) ||
      (code >= 0x274c && code <= 0x274c) ||
      (code >= 0x274e && code <= 0x274e) ||
      (code >= 0x2753 && code <= 0x2755) ||
      (code >= 0x2757 && code <= 0x2757) ||
      (code >= 0x2795 && code <= 0x2797) ||
      (code >= 0x27b0 && code <= 0x27b0) ||
      (code >= 0x27bf && code <= 0x27bf) ||
      (code >= 0x2b1b && code <= 0x2b1c) ||
      (code >= 0x2b50 && code <= 0x2b50) ||
      (code >= 0x2b55 && code <= 0x2b55) ||
      (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
      (code >= 0xa960 && code <= 0xa97c) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe19) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x1f000 && code <= 0x1f9ff);
    width += wide ? 2 : 1;
  }
  return width;
}

export function visualRowsForLine(line: string, columns: number): number {
  const plain = stripVTControlCharacters(line);
  const cols = Math.max(1, columns);
  const w = approxStringWidth(plain);
  return Math.max(1, Math.ceil(w / cols));
}

export function countVisualRowsForLines(lines: string[], columns: number | undefined): number {
  const cols =
    columns !== undefined && columns > 0
      ? columns
      : process.stdout.columns && process.stdout.columns > 0
        ? process.stdout.columns
        : 80;
  return lines.reduce((sum, line) => sum + visualRowsForLine(line, cols), 0);
}

function truncateToWidth(text: string, width: number): string {
  let used = 0;
  let end = 0;
  for (const char of text) {
    used += approxStringWidth(char);
    if (used > width) break;
    end += char.length;
  }
  return text.slice(0, end);
}

/** Wrap detail text into fixed row count so prompt height stays constant across selection changes. */
export function formatDetailLines(
  detail: string | undefined,
  width: number,
  maxLines: number
): string[] {
  const safeWidth = Math.max(1, width);
  const normalized = detail?.replace(/\s+/g, ' ').trim() ?? '';
  const lines: string[] = [];
  let remaining = normalized;

  while (remaining && lines.length < maxLines) {
    if (approxStringWidth(remaining) <= safeWidth) {
      lines.push(remaining);
      remaining = '';
      break;
    }

    const candidate = truncateToWidth(remaining, safeWidth);
    const breakAt = candidate.lastIndexOf(' ');
    if (breakAt > 0) {
      lines.push(candidate.slice(0, breakAt).trimEnd());
      remaining = remaining.slice(breakAt).trimStart();
    } else {
      lines.push(candidate);
      remaining = remaining.slice(candidate.length).trimStart();
    }
  }

  if (remaining && lines.length > 0) {
    const last = lines.length - 1;
    lines[last] = `${truncateToWidth(lines[last]!, Math.max(0, safeWidth - 1)).trimEnd()}…`;
  }

  while (lines.length < maxLines) lines.push('');
  return lines;
}

export function buildSearchEntries<T>(
  items: SearchItem<T>[],
  selectGroups: boolean,
  collapsedGroups: ReadonlySet<string> = new Set()
): SearchEntry<T>[] {
  if (!selectGroups) return items.map((item) => ({ type: 'item', item }));

  const entries: SearchEntry<T>[] = [];
  let index = 0;

  while (index < items.length) {
    const item = items[index]!;
    if (!item.group) {
      entries.push({ type: 'item', item });
      index += 1;
      continue;
    }

    const groupItems: SearchItem<T>[] = [];
    while (index < items.length && items[index]!.group === item.group) {
      groupItems.push(items[index]!);
      index += 1;
    }

    const collapsed = collapsedGroups.has(item.group);
    entries.push({ type: 'group', group: item.group, items: groupItems, collapsed });
    if (!collapsed) {
      entries.push(...groupItems.map((groupItem) => ({ type: 'item' as const, item: groupItem })));
    }
  }

  return entries;
}

export function filterSearchItems<T>(items: SearchItem<T>[], query: string): SearchItem<T>[] {
  if (!query) return items;
  const lowerQuery = query.toLowerCase();
  return items.filter(
    (item) =>
      item.label.toLowerCase().includes(lowerQuery) ||
      String(item.value).toLowerCase().includes(lowerQuery)
  );
}

export function toggleSearchEntry<T>(selected: Set<T>, entry: SearchEntry<T> | undefined): void {
  if (entry?.type === 'group') {
    const allSelected = entry.items.every((item) => selected.has(item.value));
    for (const item of entry.items) {
      if (allSelected) {
        selected.delete(item.value);
      } else {
        selected.add(item.value);
      }
    }
  } else if (entry?.type === 'item') {
    if (selected.has(entry.item.value)) {
      selected.delete(entry.item.value);
    } else {
      selected.add(entry.item.value);
    }
  }
}

/** Items with one entry per value; an item shown under several groups counts once. */
function distinctItems<T>(items: SearchItem<T>[]): SearchItem<T>[] {
  const seen = new Set<T>();
  return items.filter((item) => !seen.has(item.value) && seen.add(item.value));
}

export type SelectAllState = 'none' | 'partial' | 'all';

export function getSelectAllState<T>(
  selected: ReadonlySet<T>,
  items: SearchItem<T>[]
): SelectAllState {
  const selectedCount = items.filter((item) => selected.has(item.value)).length;
  if (selectedCount === 0) return 'none';
  if (selectedCount === items.length) return 'all';
  return 'partial';
}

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

export async function searchMultiselect<T>(
  options: SearchMultiselectOptions<T>
): Promise<T[] | symbol> {
  const {
    message,
    items,
    maxVisible = 8,
    initialSelected = [],
    required = false,
    lockedSection,
    searchable = true,
    showDetail = false,
    detailLines = 2,
    showSelectedSummary = true,
    selectGroups = false,
    selectAll = false,
  } = options;

  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: silentOutput,
      terminal: false,
    });

    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
    }
    readline.emitKeypressEvents(process.stdin, rl);

    let query = '';
    let cursor = 0;
    const selected = new Set<T>(initialSelected);
    const collapsedGroups = new Set<string>();
    let validationError: string | null = null;
    let lastRenderHeight = 0;

    const lockedValues = lockedSection ? lockedSection.items.map((i) => i.value) : [];
    const uniqueItems = distinctItems(items);

    const formatSelectionSummary = (maxExtra: number): string => {
      const extraLabels = uniqueItems
        .filter((item) => selected.has(item.value))
        .map((item) => item.label);
      if (lockedSection && lockedSection.items.length > 0) {
        const lockedTotal = lockedSection.items.length + (lockedSection.hiddenCount ?? 0);
        const lockedLabel =
          lockedSection.hiddenCount && lockedSection.hiddenCount > 0
            ? `${lockedSection.title.replace(/\s*\([^)]*\)\s*$/, '')} (${lockedTotal})`
            : formatList(
                lockedSection.items.map((i) => i.label),
                3
              );
        return extraLabels.length > 0
          ? `${lockedLabel} + ${formatList(extraLabels, maxExtra)}`
          : lockedLabel;
      }
      return formatList(extraLabels, maxExtra);
    };

    const getFiltered = (): SearchItem<T>[] => filterSearchItems(items, query);

    // Expand groups while filtering without mutating the user's collapsed set.
    const canCollapse = (): boolean => selectGroups && !query;

    const render = (state: 'active' | 'submit' | 'cancel' = 'active'): void => {
      const lines: string[] = [];
      const filtered = getFiltered();
      const entries = buildSearchEntries(
        filtered,
        selectGroups,
        query ? undefined : collapsedGroups
      );
      const hasSelectAll = selectAll && items.length > 0;
      const entryCursor = cursor - (hasSelectAll ? 1 : 0);

      const icon =
        state === 'active'
          ? validationError
            ? pc.yellow('▲')
            : S_STEP_ACTIVE
          : state === 'cancel'
            ? S_STEP_CANCEL
            : S_STEP_SUBMIT;
      const activeBar = validationError ? pc.yellow('│') : S_BAR_ACTIVE;
      const activeEnd = validationError ? pc.yellow('└') : S_BAR_END_ACTIVE;
      lines.push(`${icon}  ${pc.bold(message)}`);

      if (state === 'active') {
        if (lockedSection && lockedSection.items.length > 0) {
          const shownLocked = lockedSection.items.slice(0, 2).map((i) => i.label);
          const lockedTotal = lockedSection.items.length + (lockedSection.hiddenCount ?? 0);
          const remainingLocked = lockedTotal - shownLocked.length;
          const lockedList =
            remainingLocked > 0
              ? `${shownLocked.join(', ')} +${remainingLocked} more`
              : shownLocked.join(', ');
          lines.push(
            `${activeBar}  ${S_RADIO_ACTIVE} ${pc.dim(lockedSection.title)} ${pc.dim(`· ${lockedList}`)}`
          );
        }

        if (searchable) {
          const searchInput = query
            ? `${query}${pc.inverse(' ')}`
            : `${pc.inverse('T')}${pc.dim('ype to filter…')}`;
          lines.push(`${activeBar}  ${pc.dim('Search:')} ${searchInput}`);
          lines.push(`${activeBar}`);
        }

        if (hasSelectAll) {
          const selectedCount = uniqueItems.filter((item) => selected.has(item.value)).length;
          const selectAllState = getSelectAllState(selected, uniqueItems);
          const radio =
            selectAllState === 'all'
              ? S_RADIO_ACTIVE
              : selectAllState === 'partial'
                ? pc.yellow('◐')
                : S_RADIO_INACTIVE;
          const isCursor = cursor === 0;
          const prefix = isCursor ? pc.cyan('❯') : ' ';
          const label = isCursor ? pc.underline(pc.bold('Select All')) : pc.bold('Select All');
          lines.push(
            `${activeBar} ${prefix} ${radio} ${label} ${pc.dim(`(${selectedCount}/${uniqueItems.length})`)}`
          );
          lines.push(`${activeBar}   ${S_BAR_H.repeat(36)}`);
        }

        const columns =
          process.stdout.columns && process.stdout.columns > 0 ? process.stdout.columns : 80;

        const keybindHint = searchable
          ? canCollapse()
            ? '↑↓ move · ←→ collapse/expand · space toggle · ctrl+a all · enter confirm'
            : '↑↓ move · space toggle · ctrl+a all · enter confirm'
          : '↑↓ move · ←→ collapse/expand · space toggle · enter confirm';

        const buildFooterLines = (
          includeDetail: boolean,
          includeSelectedSummary: boolean
        ): string[] => {
          const footerLines: string[] = [];

          if (includeDetail) {
            const entry = entries[entryCursor];
            const detail =
              hasSelectAll && cursor === 0
                ? `Select or clear all ${uniqueItems.length} skills.`
                : entry?.type === 'group'
                  ? `Select all ${entry.items.length} skills in ${entry.group}.`
                  : entry?.item.detail;
            const detailWidth = Math.max(1, columns - 5);
            footerLines.push(`${activeBar}`);
            for (const line of formatDetailLines(detail, detailWidth, detailLines)) {
              footerLines.push(`${activeBar}  ${pc.dim(line)}`);
            }
          }

          if (includeSelectedSummary) {
            if (lockedSection && lockedSection.items.length > 0) {
              const lockedTotal = lockedSection.items.length + (lockedSection.hiddenCount ?? 0);
              const extraCount = uniqueItems.filter((item) => selected.has(item.value)).length;
              const countLine =
                extraCount > 0
                  ? `${lockedTotal} universal + ${extraCount} selected`
                  : `${lockedTotal} universal`;
              footerLines.push(`${activeBar}`);
              footerLines.push(`${activeBar}  ${pc.dim(countLine)}`);
            } else {
              const extraLabels = uniqueItems
                .filter((item) => selected.has(item.value))
                .map((item) => item.label);
              if (extraLabels.length > 0) {
                footerLines.push(`${activeBar}`);
                footerLines.push(
                  `${activeBar}  ${pc.green('Selected:')} ${formatList(extraLabels, 3)}`
                );
              }
            }
          }

          if (validationError) {
            footerLines.push(`${activeEnd}  ${pc.yellow(validationError)}`);
          } else {
            footerLines.push(`${activeEnd}  ${pc.dim(keybindHint)}`);
          }
          return footerLines;
        };

        const buildItemLines = (visibleLimit: number): string[] => {
          if (filtered.length === 0) {
            const lockedMatches =
              query && lockedSection ? filterSearchItems(lockedSection.items, query) : undefined;
            const emptyMessage = lockedMatches?.length
              ? `Already included: ${lockedMatches.map((item) => item.label).join(', ')}`
              : 'No matches found';
            return [`${activeBar}  ${pc.dim(emptyMessage)}`];
          }

          const itemLines: string[] = [];
          const visibleStart = Math.max(
            0,
            Math.min(entryCursor - Math.floor(visibleLimit / 2), entries.length - visibleLimit)
          );
          const visibleEnd = Math.min(entries.length, visibleStart + visibleLimit);
          const visibleEntries = entries.slice(visibleStart, visibleEnd);

          const hasVisibleHints = visibleEntries.some(
            (entry) => entry.type === 'item' && Boolean(entry.item.hint)
          );
          const maxLabelWidth = hasVisibleHints
            ? Math.min(
                Math.max(
                  0,
                  ...visibleEntries.map((entry) =>
                    entry.type === 'item' ? approxStringWidth(entry.item.label) : 0
                  )
                ),
                32
              )
            : 0;

          for (let i = 0; i < visibleEntries.length; i++) {
            const entry = visibleEntries[i]!;
            const actualIndex = visibleStart + i;
            const isCursor = actualIndex === entryCursor;

            if (entry.type === 'group') {
              const selectedCount = entry.items.filter((item) => selected.has(item.value)).length;
              const radio =
                selectedCount === entry.items.length
                  ? S_RADIO_ACTIVE
                  : selectedCount > 0
                    ? pc.yellow('◐')
                    : S_RADIO_INACTIVE;
              const label = isCursor ? pc.underline(pc.bold(entry.group)) : pc.bold(entry.group);
              const prefix = isCursor ? pc.cyan('❯') : ' ';
              const disclosure = pc.dim(entry.collapsed ? '▸' : '▾');
              itemLines.push(`${activeBar} ${prefix} ${disclosure} ${radio} ${label}`);
              continue;
            }

            const item = entry.item;
            const isSelected = selected.has(item.value);
            const radio = isSelected ? S_RADIO_ACTIVE : S_RADIO_INACTIVE;
            const label = isCursor ? pc.underline(item.label) : item.label;
            const hintPad = item.hint
              ? ' '.repeat(Math.max(2, maxLabelWidth - approxStringWidth(item.label) + 2))
              : '';
            const hint = item.hint ? `${hintPad}${pc.dim(item.hint)}` : '';

            const prefix = isCursor ? pc.cyan('❯') : ' ';
            const groupItems =
              selectGroups && item.group ? filtered.filter((i) => i.group === item.group) : [];
            const isLastInGroup = groupItems.at(-1) === item;
            const tree = groupItems.length > 0 ? `${pc.dim(isLastInGroup ? '└─' : '├─')} ` : '';
            itemLines.push(`${activeBar} ${prefix} ${tree}${radio} ${label}${hint}`);
          }

          const hiddenBefore = visibleStart;
          const hiddenAfter = entries.length - visibleEnd;
          if (hiddenBefore > 0 || hiddenAfter > 0) {
            const parts: string[] = [];
            if (hiddenBefore > 0) parts.push(`↑ ${hiddenBefore} more`);
            if (hiddenAfter > 0) parts.push(`↓ ${hiddenAfter} more`);
            itemLines.push(`${activeBar}  ${pc.dim(parts.join('  '))}`);
          }

          return itemLines;
        };

        const terminalRows =
          process.stdout.rows && process.stdout.rows > 0 ? process.stdout.rows : undefined;
        const maxFrameRows = terminalRows ? Math.max(1, terminalRows - 1) : undefined;

        const fitFrame = (
          includeDetail: boolean,
          includeSelectedSummary: boolean
        ): { itemLines: string[]; footerLines: string[]; frameRows: number } => {
          const footerLines = buildFooterLines(includeDetail, includeSelectedSummary);
          let visibleLimit = Math.max(1, maxVisible);
          let itemLines = buildItemLines(visibleLimit);
          let frameRows = countVisualRowsForLines(
            [...lines, ...itemLines, ...footerLines],
            columns
          );

          while (maxFrameRows && frameRows > maxFrameRows && visibleLimit > 1) {
            visibleLimit -= 1;
            itemLines = buildItemLines(visibleLimit);
            frameRows = countVisualRowsForLines([...lines, ...itemLines, ...footerLines], columns);
          }

          return { itemLines, footerLines, frameRows };
        };

        let includeDetail = showDetail;
        let includeSelectedSummary = showSelectedSummary;
        let fitted = fitFrame(includeDetail, includeSelectedSummary);

        // Drop optional detail pane on short terminals before shrinking selectable rows.
        if (maxFrameRows && fitted.frameRows > maxFrameRows && includeDetail) {
          includeDetail = false;
          fitted = fitFrame(includeDetail, includeSelectedSummary);
        }
        if (maxFrameRows && fitted.frameRows > maxFrameRows && includeSelectedSummary) {
          includeSelectedSummary = false;
          fitted = fitFrame(includeDetail, includeSelectedSummary);
        }

        lines.push(...fitted.itemLines, ...fitted.footerLines);
      } else if (state === 'submit') {
        lines.push(`${S_BAR}  ${pc.dim(formatSelectionSummary(5))}`);
      } else if (state === 'cancel') {
        lines.push(`${S_BAR}  ${pc.strikethrough(pc.dim('Cancelled'))}`);
      }

      // Emit clear sequence and next frame together to avoid redraw flicker.
      const clearPreviousFrame = lastRenderHeight > 0 ? `\x1b[${lastRenderHeight}A\x1b[J` : '';
      process.stdout.write(clearPreviousFrame + lines.join('\n') + '\n');
      // Track wrapped physical rows so redraw clears the full previous frame.
      lastRenderHeight = countVisualRowsForLines(lines, process.stdout.columns);
    };

    const cleanup = (): void => {
      rl.removeListener('close', closeHandler);
      process.stdin.removeListener('keypress', keypressHandler);
      if (process.stdin.isTTY) {
        process.stdin.setRawMode(false);
      }
      rl.close();
    };

    let settled = false;

    const submit = (): void => {
      if (settled) return;
      if (required && selected.size === 0 && lockedValues.length === 0) {
        validationError = 'Select at least one option';
        render();
        return;
      }
      validationError = null;
      settled = true;
      render('submit');
      cleanup();
      resolve([...lockedValues, ...Array.from(selected)]);
    };

    const cancel = (): void => {
      if (settled) return;
      settled = true;
      render('cancel');
      cleanup();
      resolve(cancelSymbol);
    };

    // Cancel on stdin EOF so non-TTY/piped runs do not hang or exit 0.
    const closeHandler = (): void => {
      cancel();
    };

    const keypressHandler = (_str: string, key: readline.Key): void => {
      if (!key) return;

      const entries = buildSearchEntries(
        getFiltered(),
        selectGroups,
        query ? undefined : collapsedGroups
      );
      const hasSelectAll = selectAll && items.length > 0;
      const cursorOffset = hasSelectAll ? 1 : 0;
      const entry = entries[cursor - cursorOffset];

      if (key.name === 'return') {
        submit();
        return;
      }

      validationError = null;

      if (key.name === 'escape' || (key.ctrl && key.name === 'c')) {
        cancel();
        return;
      }

      if (key.name === 'up' || (key.ctrl && key.name === 'p')) {
        cursor = Math.max(0, cursor - 1);
        render();
        return;
      }

      if (key.name === 'down' || (key.ctrl && key.name === 'n')) {
        cursor = Math.max(0, Math.min(entries.length + cursorOffset - 1, cursor + 1));
        render();
        return;
      }

      if (canCollapse() && key.name === 'right') {
        if (entry?.type === 'group' && entry.collapsed) {
          collapsedGroups.delete(entry.group);
          render();
        }
        return;
      }

      if (canCollapse() && key.name === 'left') {
        const group = entry?.type === 'group' ? entry.group : entry?.item.group;
        if (group) {
          collapsedGroups.add(group);
          const collapsedEntries = buildSearchEntries(getFiltered(), selectGroups, collapsedGroups);
          cursor =
            collapsedEntries.findIndex(
              (collapsedEntry) => collapsedEntry.type === 'group' && collapsedEntry.group === group
            ) + cursorOffset;
          render();
        }
        return;
      }

      if (key.name === 'space') {
        if (hasSelectAll && cursor === 0) {
          toggleAllItems(selected, items);
        } else {
          toggleSearchEntry(selected, entry);
        }
        render();
        return;
      }
      if (key.ctrl && key.name === 'a') {
        const filtered = getFiltered();
        const allSelected = filtered.every((item) => selected.has(item.value));
        for (const item of filtered) {
          if (allSelected) selected.delete(item.value);
          else selected.add(item.value);
        }
        render();
        return;
      }

      if (key.name === 'backspace') {
        // Remove a whole code point: an astral character takes two UTF-16
        // units, and slicing a single pair in half corrupts the query.
        query = [...query].slice(0, -1).join('');
        cursor = 0;
        render();
        return;
      }

      if (
        searchable &&
        key.sequence &&
        !key.ctrl &&
        !key.meta &&
        !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(key.sequence)
      ) {
        query += key.sequence;
        cursor = 0;
        render();
        return;
      }
    };

    process.stdin.on('keypress', keypressHandler);
    rl.on('close', closeHandler);

    // Guard against stdin already at EOF (e.g. consumed by an earlier spinner) where 'close' never fires.
    if (process.stdin.readableEnded || process.stdin.destroyed) {
      cancel();
      return;
    }

    render();
  });
}

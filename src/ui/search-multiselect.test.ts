import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  approxStringWidth,
  buildSearchEntries,
  cancelSymbol,
  formatDetailLines,
  searchMultiselect,
  toggleAllItems,
  toggleSearchEntry,
  visualRowsForLine,
  type SearchItem,
} from './search-multiselect.ts';

const items: SearchItem<string>[] = [
  { value: 'ask-matt', label: 'ask-matt', group: 'Engineering' },
  { value: 'tdd', label: 'tdd', group: 'Engineering' },
  { value: 'kmp-module-setup', label: 'kmp-module-setup', group: 'Team Mobile' },
  { value: 'kmp-test-seams', label: 'kmp-test-seams', group: 'Team Mobile' },
  { value: 'loose-skill', label: 'loose-skill' },
];

const groupNames = (entries: ReturnType<typeof buildSearchEntries<string>>) =>
  entries.filter((e) => e.type === 'group').map((e) => (e.type === 'group' ? e.group : ''));

const itemValues = (entries: ReturnType<typeof buildSearchEntries<string>>) =>
  entries.filter((e) => e.type === 'item').map((e) => (e.type === 'item' ? e.item.value : ''));

const typeText = (text: string) => {
  for (const char of text) {
    process.stdin.emit('keypress', char, { name: char, sequence: char });
  }
};

const press = (name: string) => process.stdin.emit('keypress', '', { name });

const lastFrame = (write: ReturnType<typeof vi.spyOn>) =>
  stripVTControlCharacters(String(write.mock.calls.at(-1)?.[0] ?? ''));

describe('grouped search helpers', () => {
  it('groups items and keeps ungrouped items as plain rows', () => {
    const entries = buildSearchEntries(items, true);
    expect(groupNames(entries)).toEqual(['Engineering', 'Team Mobile']);
    expect(itemValues(entries)).toContain('loose-skill');
  });

  it('deselects a group only when every shown item is already selected', () => {
    const entries = buildSearchEntries(items, true);
    const group = entries.find((e) => e.type === 'group');
    const selected = new Set<string>(['ask-matt']);
    toggleSearchEntry(selected, group);
    expect([...selected].sort()).toEqual(['ask-matt', 'tdd']);
    toggleSearchEntry(selected, group);
    expect([...selected]).toEqual([]);
  });
});

describe('searchMultiselect with groups and search', () => {
  const groupedItems = items.filter((item) => item.group);

  const startPrompt = (extra: { selectAll?: boolean } = {}) =>
    searchMultiselect({
      message: 'Select skills',
      items: groupedItems,
      selectGroups: true,
      searchable: true,
      ...extra,
    });

  it('collapses and expands with ←/→ when no query is active and toggles the hint while filtering', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const prompt = startPrompt();

    expect(lastFrame(write)).toContain('←→ collapse/expand');

    press('left');
    expect(lastFrame(write)).not.toContain('ask-matt');

    press('right');
    expect(lastFrame(write)).toContain('ask-matt');

    typeText('k');
    expect(lastFrame(write)).not.toContain('←→ collapse/expand');

    press('backspace');
    expect(lastFrame(write)).toContain('←→ collapse/expand');

    press('escape');
    await expect(prompt).resolves.toBe(cancelSymbol);
    write.mockRestore();
  });

  it('makes ← and → genuine no-ops while filtering', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const prompt = startPrompt();

    typeText('k');
    write.mockClear();
    press('left');
    press('right');
    expect(write).not.toHaveBeenCalled();

    // Clearing the query must still show all groups expanded.
    press('backspace');
    const frame = lastFrame(write);
    expect(frame).toContain('kmp-module-setup');
    expect(frame).toContain('tdd');

    press('escape');
    await expect(prompt).resolves.toBe(cancelSymbol);
    write.mockRestore();
  });

  it('clamps cursor at 0 when pressing down on an empty filter result', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const prompt = startPrompt({ selectAll: false });

    typeText('zzzz');
    press('down');
    press('down');
    // Clearing the filter keeps the cursor at row 0 (Engineering group) rather than -1.
    for (let i = 0; i < 4; i++) press('backspace');
    press('space');
    press('return');

    await expect(prompt).resolves.toEqual(['ask-matt', 'tdd']);
    write.mockRestore();
  });

  it('accepts astral characters, ignores non-printable sequences, and backspaces whole code points', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const prompt = startPrompt();

    // Node readline delivers an astral character (emoji, 𠮷) as one keypress
    // whose sequence is the full surrogate pair.
    for (const char of ['😀', '𠮷']) {
      process.stdin.emit('keypress', char, { name: char, sequence: char });
    }
    expect(lastFrame(write)).toContain('Search: 😀𠮷');

    // Control characters (C0/DEL/C1), escape sequences, line/paragraph separators, and lone surrogates are ignored.
    for (const sequence of ['\x1b[A', '\x7f', '\u009b', '\u2028', '\u2029', '\uD83D']) {
      process.stdin.emit('keypress', sequence, { sequence });
    }
    expect(lastFrame(write)).toContain('Search: 😀𠮷');

    press('backspace');
    expect(lastFrame(write)).toContain('Search: 😀');
    expect(lastFrame(write)).not.toContain('𠮷');

    press('backspace');
    expect(lastFrame(write)).not.toContain('😀');

    press('escape');
    await expect(prompt).resolves.toBe(cancelSymbol);
    write.mockRestore();
  });
});

describe('searchMultiselect keyboard navigation', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([true, false])(
    'supports Ctrl+P/Ctrl+N with searchable=%s and clamps at list boundaries',
    async (searchable) => {
      vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      const prompt = searchMultiselect({
        message: 'Select skills',
        items: ['one', 'two', 'three'].map((value) => ({ value, label: value })),
        searchable,
      });

      try {
        process.stdin.emit('keypress', '\x10', { name: 'p', ctrl: true });
        process.stdin.emit('keypress', ' ', { name: 'space' });
        for (let i = 0; i < 3; i++) {
          process.stdin.emit('keypress', '\x0e', { name: 'n', ctrl: true });
        }
        process.stdin.emit('keypress', ' ', { name: 'space' });
        process.stdin.emit('keypress', '\x10', { name: 'p', ctrl: true });
        process.stdin.emit('keypress', ' ', { name: 'space' });
        process.stdin.emit('keypress', '\r', { name: 'return' });

        await expect(prompt).resolves.toEqual(['one', 'three', 'two']);
      } finally {
        process.stdin.emit('keypress', '', { name: 'escape' });
        await prompt;
      }
    }
  );

  it('keeps a combining accent on the last cell without counting an extra row', () => {
    const word = 'Cafe\u0301';
    expect(visualRowsForLine(word, 4)).toBe(1);
    expect(formatDetailLines(`${word} noir`, 4, 2)).toEqual([word, 'noir']);
    expect(formatDetailLines('😀e\u0301\u0327 abc', 3, 2)).toEqual(['😀e\u0301\u0327', 'abc']);
  });

  it('measures CJK width, wraps detail lines, and toggles Select All items', () => {
    expect(approxStringWidth('中')).toBe(2);
    expect(approxStringWidth('中文')).toBe(4);

    const lines = formatDetailLines('One two three four five six seven eight nine', 16, 2);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/…$/);
    expect(lines.every((line) => approxStringWidth(line) <= 16)).toBe(true);

    const toggleItems = [
      { value: 'review', label: 'code-review' },
      { value: 'design', label: 'codebase-design' },
    ];
    const selected = new Set<string>();
    toggleAllItems(selected, toggleItems);
    expect(selected).toEqual(new Set(['review', 'design']));
    toggleAllItems(selected, toggleItems);
    expect(selected).toEqual(new Set());
  });

  it('redraws in one write, reports locked agent matches, and updates Select All count', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      // Single-write redraw on navigation
      const navPrompt = searchMultiselect({
        message: 'Select skills',
        items: [
          { value: 'one', label: 'one' },
          { value: 'two', label: 'two' },
        ],
      });
      write.mockClear();
      process.stdin.emit('keypress', '', { name: 'down' });
      expect(write).toHaveBeenCalledTimes(1);
      process.stdin.emit('keypress', '', { name: 'escape' });
      await expect(navPrompt).resolves.toBe(cancelSymbol);

      // Locked agent search hint
      const lockedPrompt = searchMultiselect({
        message: 'Select agents',
        items: [{ value: 'cursor', label: 'Cursor' }],
        lockedSection: {
          title: 'Universal (.agents/skills)',
          items: [
            { value: 'codex', label: 'Codex' },
            { value: 'opencode', label: 'OpenCode' },
          ],
        },
      });
      const type = (query: string) => {
        for (const sequence of query) {
          process.stdin.emit('keypress', sequence, { sequence });
        }
        return stripVTControlCharacters(String(write.mock.calls.at(-1)?.[0]));
      };
      try {
        const match = type('codex');
        expect(match).toContain('Already included: Codex');
        expect(match).not.toContain('No matches found');
        expect(type('zz')).toContain('No matches found');
      } finally {
        process.stdin.emit('keypress', '', { name: 'return' });
        await expect(lockedPrompt).resolves.toEqual(['codex', 'opencode']);
      }

      // Select All rendering & count updates
      const selectAllPrompt = searchMultiselect({
        message: 'Select skills',
        items: [
          { value: 'one', label: 'one' },
          { value: 'two', label: 'two' },
        ],
        selectAll: true,
        required: true,
      });
      const initial = stripVTControlCharacters(String(write.mock.calls.at(-1)?.[0]));
      expect(initial).toContain('Select All (0/2)');
      expect(initial).toMatch(/Select All \(0\/2\)\n│\s+─+/);

      process.stdin.emit('keypress', '', { name: 'space' });
      expect(stripVTControlCharacters(String(write.mock.calls.at(-1)?.[0]))).toContain(
        'Select All (2/2)'
      );

      process.stdin.emit('keypress', '', { name: 'down' });
      process.stdin.emit('keypress', '', { name: 'space' });
      expect(stripVTControlCharacters(String(write.mock.calls.at(-1)?.[0]))).toContain(
        'Select All (1/2)'
      );

      process.stdin.emit('keypress', '', { name: 'escape' });
      await expect(selectAllPrompt).resolves.toBe(cancelSymbol);

      // Value shown under two groups counts once in totals and summaries
      const multiGroupPrompt = searchMultiselect({
        message: 'Select skills',
        items: [
          { value: 'shared', label: 'shared', group: 'Alpha' },
          { value: 'one', label: 'one', group: 'Alpha' },
          { value: 'shared', label: 'shared', group: 'Beta' },
        ],
        selectAll: true,
        searchable: false,
        showDetail: true,
        showSelectedSummary: true,
      });
      const multiInitial = stripVTControlCharacters(String(write.mock.calls.at(-1)?.[0]));
      expect(multiInitial).toContain('Select All (0/2)');
      expect(multiInitial).toContain('Select or clear all 2 skills.');

      process.stdin.emit('keypress', '', { name: 'space' });
      const multiSelected = stripVTControlCharacters(String(write.mock.calls.at(-1)?.[0]));
      expect(multiSelected).toContain('Select All (2/2)');
      expect(multiSelected).toContain('Selected: shared, one');

      process.stdin.emit('keypress', '', { name: 'return' });
      await expect(multiGroupPrompt).resolves.toEqual(['shared', 'one']);
      expect(stripVTControlCharacters(String(write.mock.calls.at(-1)?.[0]))).toContain(
        '│  shared, one\n'
      );
    } finally {
      write.mockRestore();
    }
  });

  it('keeps the full prompt inside a short terminal viewport', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const originalRows = Object.getOwnPropertyDescriptor(process.stdout, 'rows');
    const originalColumns = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
    Object.defineProperty(process.stdout, 'rows', { configurable: true, value: 12 });
    Object.defineProperty(process.stdout, 'columns', { configurable: true, value: 80 });

    const prompt = searchMultiselect({
      message: 'Select skills',
      items: Array.from({ length: 20 }, (_, index) => ({
        value: `skill-${index + 1}`,
        label: `skill-${index + 1}`,
        group: 'Example Skills',
        detail: `Description for skill ${index + 1}`,
      })),
      selectAll: true,
      selectGroups: true,
      searchable: false,
      showDetail: true,
      showSelectedSummary: false,
      maxVisible: 20,
    });

    try {
      const initial = stripVTControlCharacters(String(write.mock.calls.at(-1)?.[0]));
      expect(initial).toContain('Select All (0/20)');
      expect(initial).toContain('↓');
      expect(initial).not.toContain('Description');
      expect(initial.trimEnd().split('\n')).toHaveLength(11);
    } finally {
      process.stdin.emit('keypress', '', { name: 'escape' });
      await expect(prompt).resolves.toBe(cancelSymbol);
      write.mockRestore();
      if (originalRows) Object.defineProperty(process.stdout, 'rows', originalRows);
      else delete (process.stdout as { rows?: number }).rows;
      if (originalColumns) Object.defineProperty(process.stdout, 'columns', originalColumns);
      else delete (process.stdout as { columns?: number }).columns;
    }
  });

  it('shows inline validation when required and summarizes locked counts accurately', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const reqPrompt = searchMultiselect({
        message: 'Select skills',
        items: [{ value: 'a', label: 'alpha' }],
        required: true,
      });
      press('return');
      expect(lastFrame(write)).toContain('Select at least one option');
      press('space');
      expect(lastFrame(write)).not.toContain('Select at least one option');
      press('return');
      await expect(reqPrompt).resolves.toEqual(['a']);

      const lockedPrompt = searchMultiselect({
        message: 'Select agents',
        items: [
          { value: 'claude-code', label: 'Claude Code' },
          { value: 'windsurf', label: 'Windsurf' },
        ],
        initialSelected: ['claude-code'],
        lockedSection: {
          title: 'Universal (.agents/skills)',
          items: [
            { value: 'codex', label: 'Codex' },
            { value: 'cursor', label: 'Cursor' },
          ],
          hiddenCount: 5,
        },
      });
      expect(lastFrame(write)).toContain('7 universal + 1 selected');
      press('return');
      await expect(lockedPrompt).resolves.toEqual(['codex', 'cursor', 'claude-code']);
      expect(lastFrame(write)).toContain('Universal (7) + Claude Code');
    } finally {
      write.mockRestore();
    }
  });
});

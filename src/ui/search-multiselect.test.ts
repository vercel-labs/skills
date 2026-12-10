import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildSearchEntries,
  cancelSymbol,
  searchMultiselect,
  toggleSearchEntry,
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
});

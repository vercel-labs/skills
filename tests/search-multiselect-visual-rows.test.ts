import { describe, expect, it } from 'vitest';
import {
  approxStringWidth,
  formatDetailLines,
  toggleAllItems,
} from '../src/ui/search-multiselect.ts';

describe('searchMultiselect visual row counting', () => {
  it('treats common CJK as double-width', () => {
    expect(approxStringWidth('中')).toBe(2);
    expect(approxStringWidth('中文')).toBe(4);
  });

  it('wraps and truncates long descriptions inside the reserved detail pane', () => {
    const lines = formatDetailLines('One two three four five six seven eight nine', 16, 2);

    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/…$/);
    expect(lines.every((line) => approxStringWidth(line) <= 16)).toBe(true);
  });

  it('selects every skill from Select All, then clears them on the next toggle', () => {
    const items = [
      { value: 'review', label: 'code-review' },
      { value: 'design', label: 'codebase-design' },
    ];
    const selected = new Set<string>();

    toggleAllItems(selected, items);
    expect(selected).toEqual(new Set(['review', 'design']));

    toggleAllItems(selected, items);
    expect(selected).toEqual(new Set());
  });
});

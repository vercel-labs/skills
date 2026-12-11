import { select } from '@clack/prompts';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { configurePromptKeybindings } from './prompts.ts';

const options = [
  { value: 'project', label: 'Project' },
  { value: 'global', label: 'Global' },
];

describe('configurePromptKeybindings', () => {
  it.each([
    ['Ctrl+N', '\x0e', 'project', 'global'],
    ['Ctrl+P', '\x10', 'global', 'project'],
    ['down arrow', '\x1b[B', 'project', 'global'],
    ['up arrow', '\x1b[A', 'global', 'project'],
  ])('navigates Clack selects with %s', async (_label, key, initialValue, expected) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const cleanup = configurePromptKeybindings(input);
    try {
      const result = select({
        message: 'Installation scope',
        options,
        initialValue,
        input,
        output,
      });
      input.write(key);
      input.write('\r');
      await expect(result).resolves.toBe(expected);
    } finally {
      cleanup();
      expect(input.listenerCount('keypress')).toBe(0);
      input.destroy();
      output.destroy();
    }
  });
});

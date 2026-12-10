import { mkdir, rm, writeFile } from 'fs/promises';
import { join, resolve } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPluginGroupings } from '../src/skills/plugin-manifest.ts';

describe('getPluginGroupings sanitization', () => {
  const ESCAPE_DIR = join(process.cwd(), 'test-plugin-grouping-escapes');

  beforeAll(async () => {
    await mkdir(join(ESCAPE_DIR, '.claude-plugin'), { recursive: true });
    await mkdir(join(ESCAPE_DIR, 'skills', 'x'), { recursive: true });
    await mkdir(join(ESCAPE_DIR, 'skills', 'y'), { recursive: true });
    await mkdir(join(ESCAPE_DIR, 'skills', 'z'), { recursive: true });
    await writeFile(
      join(ESCAPE_DIR, '.claude-plugin', 'marketplace.json'),
      JSON.stringify({
        plugins: [
          { name: 'evil\x1b[2Jplugin', source: './', skills: ['./skills/x'] },
          { name: '\x1b[2J   ', source: './', skills: ['./skills/y'] },
          {
            name: 'long-' + '\x1b]\x1bP\x1b^\x1b_'.repeat(12_500) + '-plugin',
            source: './',
            skills: ['./skills/z'],
          },
          {
            name: '\x1b]'.repeat(25_000) + 'unused',
            source: './',
            skills: [],
          },
        ],
      })
    );
  });

  afterAll(async () => {
    await rm(ESCAPE_DIR, { recursive: true, force: true });
  });

  it('strips terminal escapes from manifest plugin names in linear time', async () => {
    const start = performance.now();
    const groupings = await getPluginGroupings(ESCAPE_DIR);
    const elapsedMs = performance.now() - start;

    const pluginName = groupings.get(resolve(ESCAPE_DIR, 'skills/x'));
    const longPluginName = groupings.get(resolve(ESCAPE_DIR, 'skills/z'));

    expect(pluginName).not.toContain('\x1b');
    expect(pluginName).toBe('evilplugin');
    expect(groupings.has(resolve(ESCAPE_DIR, 'skills/y'))).toBe(false);
    expect(longPluginName).not.toContain('\x1b');
    expect(longPluginName).toBe('long--plugin');
    expect(elapsedMs).toBeLessThan(500);
  });
});

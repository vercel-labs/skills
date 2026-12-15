import './env.ts';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseAnsiLines, resolveTerminalFrame, stripAnsi } from './ansi.ts';
import { runStory } from './harness.ts';
import {
  renderComparisonPng,
  renderComparisonSvg,
  renderTerminalPng,
  renderTerminalSvg,
} from './render-image.ts';
import { allStories } from './stories/index.ts';

const STORYBOOK_DIR = dirname(fileURLToPath(import.meta.url));
const SNAPSHOTS_DIR = join(STORYBOOK_DIR, '__snapshots__');
const UPDATE_SNAPSHOTS = process.env.UPDATE_STORYBOOK === '1';
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function assertSnapshot(filePath: string, actual: string): void {
  const normalized = `${actual}\n`;
  if (UPDATE_SNAPSHOTS) {
    mkdirSync(SNAPSHOTS_DIR, { recursive: true });
    writeFileSync(filePath, normalized, 'utf-8');
    return;
  }
  expect(
    existsSync(filePath),
    `Missing storybook snapshot: ${filePath}. Run \`pnpm storybook:update\` to generate it.`
  ).toBe(true);
  const expected = readFileSync(filePath, 'utf-8').replace(/\r\n/g, '\n');
  expect(normalized).toBe(expected);
}

describe('storybook ANSI virtual terminal & parser', () => {
  it('resolves interactive redraws, preserves inverse cursor blocks, and strips OSC sequences', () => {
    const raw =
      '\x1b[?25l\x1b]8;;https://skills.sh\x07header\x1b]8;;\x07\n' +
      'stale line 1\n' +
      'stale line 2\n' +
      '\x1b[2A\x1b[J' +
      'Search: \x1b[7m \x1b[27m\n' +
      '\x1b[38;5;250m█\x1b[0m \x1b[38;2;120;200;255mrgb\x1b[0m\x1b[?25h\n';

    const frame = resolveTerminalFrame(raw);
    const lines = parseAnsiLines(frame);

    expect(stripAnsi(frame)).toBe('header\nSearch:  \n█ rgb');
    expect(lines).toHaveLength(3);
    // Inverse cursor block space at the end of line 2 must survive trimming.
    const cursorSpan = lines[1]!.spans.at(-1)!;
    expect(cursorSpan.text).toBe(' ');
    expect(cursorSpan.style.inverse).toBe(true);
    // 256-color grayscale and 24-bit RGB foregrounds resolve to exact hex colors.
    expect(lines[2]!.spans[0]!.style.fg).toBe('#bcbcbc');
    expect(lines[2]!.spans[2]!.style.fg).toBe('#78c8ff');
  });
});

describe('storybook snapshots', () => {
  it('registers unique story ids', () => {
    const ids = allStories.map((story) => story.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeGreaterThanOrEqual(20);
  });

  for (const story of allStories) {
    it(`matches committed snapshots for ${story.id}`, async () => {
      const capture = await runStory(story);
      expect(capture.text.trim().length).toBeGreaterThan(0);

      assertSnapshot(join(SNAPSHOTS_DIR, `${capture.snapshotKey}.txt`), capture.text);
      assertSnapshot(join(SNAPSHOTS_DIR, `${capture.snapshotKey}.ansi`), capture.ansi);
    });
  }
});

describe('storybook SVG and PNG rendering', () => {
  it('renders valid SVG, retina PNG, and side-by-side Before | After comparison images', async () => {
    const bannerStory = allStories.find((story) => story.id === 'cli/banner')!;
    const groupedStory = allStories.find(
      (story) => story.id === 'prompt/search-multiselect-grouped'
    )!;
    const collapsedStory = allStories.find(
      (story) => story.id === 'prompt/search-multiselect-collapsed'
    )!;

    const banner = await runStory(bannerStory);
    const svg = renderTerminalSvg(banner);
    expect(svg.startsWith('<svg ')).toBe(true);
    expect(svg).toContain('DejaVu Sans Mono');
    expect(svg).toContain('cli / CLI Banner');

    const png = renderTerminalPng(banner);
    expect(png.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    // PNG IHDR width/height bytes sit at offsets 16..23 (big-endian uint32).
    expect(png.readUInt32BE(16)).toBeGreaterThan(600);
    expect(png.readUInt32BE(20)).toBeGreaterThan(300);

    const before = await runStory(groupedStory);
    const after = await runStory(collapsedStory);
    const compareSvg = renderComparisonSvg(before.ansi, after.ansi, before.meta);
    expect(compareSvg).toContain('BEFORE');
    expect(compareSvg).toContain('AFTER');

    const comparePng = renderComparisonPng(before.ansi, after.ansi, before.meta);
    expect(comparePng.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    expect(comparePng.readUInt32BE(16)).toBeGreaterThan(1000);
  });
});

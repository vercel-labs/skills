import './env.ts';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseAnsiLines, resolveTerminalFrame, stripAnsi } from './ansi.ts';
import { normalizeOutput, runScene } from './harness.ts';
import {
  renderComparisonPng,
  renderComparisonSvg,
  renderTerminalPng,
  renderTerminalSvg,
} from './render-image.ts';
import { allScenes } from './scenes/index.ts';

const PREVIEW_DIR = dirname(fileURLToPath(import.meta.url));
const SNAPSHOTS_DIR = join(PREVIEW_DIR, '__snapshots__');
const UPDATE_SNAPSHOTS = process.env.UPDATE_CLI_PREVIEW === '1';
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function assertSnapshot(filePath: string, actual: string): void {
  const normalized = `${actual.replace(/\r\n/g, '\n')}\n`;
  if (UPDATE_SNAPSHOTS) {
    mkdirSync(SNAPSHOTS_DIR, { recursive: true });
    writeFileSync(filePath, normalized, 'utf-8');
    return;
  }
  expect(
    existsSync(filePath),
    `Missing CLI preview snapshot: ${filePath}. Run \`pnpm cli:preview:update\` to generate it.`
  ).toBe(true);
  const expected = readFileSync(filePath, 'utf-8').replace(/\r\n/g, '\n');
  expect(normalized).toBe(expected);
}

describe('CLI preview ANSI virtual terminal & normalization', () => {
  it('resolves interactive redraws, preserves inverse cursor blocks, and normalizes Windows paths', () => {
    const raw =
      '\x1b[?25l\x1b]8;;https://skills.sh\x07header\x1b]8;;\x07\r\n' +
      'stale line 1\r\n' +
      'stale line 2\r\n' +
      '\x1b[2A\x1b[J' +
      'Search: \x1b[7m \x1b[27m\r\n' +
      '\x1b[38;5;250m█\x1b[0m \x1b[38;2;120;200;255mrgb\x1b[0m\x1b[?25h\r\n';

    const frame = resolveTerminalFrame(raw);
    const lines = parseAnsiLines(frame);

    expect(stripAnsi(frame)).toBe('header\nSearch:  \n█ rgb');
    expect(lines).toHaveLength(3);
    const cursorSpan = lines[1]!.spans.at(-1)!;
    expect(cursorSpan.text).toBe(' ');
    expect(cursorSpan.style.inverse).toBe(true);
    expect(lines[2]!.spans[0]!.style.fg).toBe('#bcbcbc');
    expect(lines[2]!.spans[2]!.style.fg).toBe('#78c8ff');

    const winOutput =
      'Effective config (local: C:\\Users\\dev\\project\\skills.config.yaml, global: C:\\Users\\dev\\.config\\skills\\config.yaml)\r\n' +
      '\x1b[36m.\\.agents\\skills\\vercel-react-best-practices\x1b[0m\r\n' +
      'node_modules\\@acme\\skills-pack\\package.json';
    expect(
      normalizeOutput(winOutput, [
        ['C:\\Users\\dev\\project', '~/project'],
        ['C:\\Users\\dev', '~'],
      ])
    ).toBe(
      'Effective config (local: ~/project/skills.config.yaml, global: ~/.config/skills/config.yaml)\n' +
        '\x1b[36m./.agents/skills/vercel-react-best-practices\x1b[0m\n' +
        'node_modules/@acme/skills-pack/package.json'
    );
    expect(normalizeOutput('.trae\\skills\\shared-skill')).toBe('.trae/skills/shared-skill');
  });
});

describe('CLI preview snapshots', () => {
  it('registers unique scene ids', () => {
    const ids = allScenes.map((scene) => scene.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeGreaterThanOrEqual(20);
  });

  for (const scene of allScenes) {
    it(`matches committed snapshots for ${scene.id}`, async () => {
      const capture = await runScene(scene);
      expect(capture.text.trim().length).toBeGreaterThan(0);

      assertSnapshot(join(SNAPSHOTS_DIR, `${capture.snapshotKey}.txt`), capture.text);
      assertSnapshot(join(SNAPSHOTS_DIR, `${capture.snapshotKey}.ansi`), capture.ansi);
    });
  }
});

describe('CLI preview SVG and PNG rendering', () => {
  it('renders valid SVG, retina PNG, and side-by-side Before | After comparison images', async () => {
    const bannerScene = allScenes.find((scene) => scene.id === 'cli/banner')!;
    const groupedScene = allScenes.find(
      (scene) => scene.id === 'prompt/search-multiselect-grouped'
    )!;
    const collapsedScene = allScenes.find(
      (scene) => scene.id === 'prompt/search-multiselect-collapsed'
    )!;

    const banner = await runScene(bannerScene);
    const svg = renderTerminalSvg(banner);
    expect(svg.startsWith('<svg ')).toBe(true);
    expect(svg).toContain('DejaVu Sans Mono');
    expect(svg).toContain('cli / CLI Banner');

    const png = renderTerminalPng(banner);
    expect(png.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    expect(png.readUInt32BE(16)).toBeGreaterThan(600);
    expect(png.readUInt32BE(20)).toBeGreaterThan(300);

    const before = await runScene(groupedScene);
    const after = await runScene(collapsedScene);
    const compareSvg = renderComparisonSvg(before.ansi, after.ansi, before.meta);
    expect(compareSvg).toContain('BEFORE');
    expect(compareSvg).toContain('AFTER');

    const comparePng = renderComparisonPng(before.ansi, after.ansi, before.meta);
    expect(comparePng.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    expect(comparePng.readUInt32BE(16)).toBeGreaterThan(1000);
  });
});

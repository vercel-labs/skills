#!/usr/bin/env node
import './env.ts';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { BOLD, CYAN, DIM, pc, RESET, YELLOW } from '../src/ui/color.ts';
import { runStory } from './harness.ts';
import {
  renderComparisonPng,
  renderComparisonSvg,
  renderGalleryHtml,
  renderTerminalPng,
  renderTerminalSvg,
  type GalleryEntry,
} from './render-image.ts';
import { allStories, filterStories } from './stories/index.ts';
import { storySnapshotKey, type StoryMeta } from './types.ts';

type ImageFormat = 'png' | 'svg' | 'both';

function showUsage(): void {
  console.log(`
${BOLD}Usage:${RESET} node storybook/index.ts [options]

${BOLD}Modes:${RESET}
  (default)                               List all registered stories
  --story <filter>                        Render matching stories live in the terminal
  --all                                   Render all stories live in the terminal
  --images [--story <filter>]             Render PNG/SVG/ANSI/TXT + index.html gallery
  --compare <before-dir> <after-dir>      Diff two rendered directories and export Before | After cards

${BOLD}Options:${RESET}
  --out <dir>                             Output directory (default: .storybook-out or .storybook-out/compare)
  --format <png|svg|both>                 Image format for --images (default: both)
  -h, --help                              Show this help message
`);
}

function printCatalog(): void {
  const idWidth = Math.max(...allStories.map((s) => s.id.length), 8);
  const titleWidth = Math.max(...allStories.map((s) => s.title.length), 10);

  console.log(`${BOLD}skills CLI Storybook${RESET} ${DIM}(${allStories.length} stories)${RESET}\n`);
  console.log(
    `  ${DIM}${'ID'.padEnd(idWidth)}  ${'TITLE'.padEnd(titleWidth)}  DESCRIPTION${RESET}`
  );
  for (const story of allStories) {
    console.log(
      `  ${CYAN}${story.id.padEnd(idWidth)}${RESET}  ${story.title.padEnd(titleWidth)}  ${DIM}${story.description}${RESET}`
    );
  }
  console.log(
    `\n${DIM}Preview one story:${RESET}  pnpm storybook --story cli/banner` +
      `\n${DIM}Export images:${RESET}      pnpm storybook:images --out .storybook-out/preview` +
      `\n${DIM}Compare branches:${RESET}   pnpm storybook:compare .storybook-out/before .storybook-out/after`
  );
}

async function renderLive(filter?: string): Promise<void> {
  const stories = filterStories(filter);
  if (stories.length === 0) {
    console.error(`${YELLOW}No stories matched filter "${filter}".${RESET}`);
    process.exitCode = 1;
    return;
  }

  for (const story of stories) {
    const capture = await runStory(story);
    const bar = '─'.repeat(Math.max(10, 76 - capture.meta.id.length));
    console.log(`\n${DIM}──${RESET} ${BOLD}${CYAN}${capture.meta.id}${RESET} ${DIM}${bar}${RESET}`);
    console.log(`${DIM}${capture.meta.title}: ${capture.meta.description}${RESET}\n`);
    console.log(capture.ansi);
  }
}

async function exportImages(options: {
  filter?: string;
  outDir: string;
  format: ImageFormat;
}): Promise<void> {
  const stories = filterStories(options.filter);
  if (stories.length === 0) {
    console.error(`${YELLOW}No stories matched filter "${options.filter}".${RESET}`);
    process.exitCode = 1;
    return;
  }

  const outDir = resolve(options.outDir);
  mkdirSync(outDir, { recursive: true });

  const galleryEntries: GalleryEntry[] = [];
  for (const story of stories) {
    const capture = await runStory(story);
    const stem = capture.snapshotKey;

    writeFileSync(join(outDir, `${stem}.ansi`), `${capture.ansi}\n`, 'utf-8');
    writeFileSync(join(outDir, `${stem}.txt`), `${capture.text}\n`, 'utf-8');

    let svgFile: string | undefined;
    let pngFile: string | undefined;

    if (options.format === 'svg' || options.format === 'both') {
      svgFile = `${stem}.svg`;
      writeFileSync(join(outDir, svgFile), renderTerminalSvg(capture), 'utf-8');
    }
    if (options.format === 'png' || options.format === 'both') {
      pngFile = `${stem}.png`;
      writeFileSync(join(outDir, pngFile), renderTerminalPng(capture));
    }

    galleryEntries.push({
      id: capture.meta.id,
      group: capture.meta.group,
      title: capture.meta.title,
      description: capture.meta.description,
      snapshotKey: stem,
      pngFile,
      svgFile,
    });
  }

  writeFileSync(join(outDir, 'index.html'), renderGalleryHtml(galleryEntries), 'utf-8');
  console.log(
    `${pc.green('Exported')} ${BOLD}${galleryEntries.length}${RESET} stories to ${CYAN}${outDir}${RESET}`
  );
  console.log(`${DIM}Gallery:${RESET} ${join(outDir, 'index.html')}`);
}

function readAnsiMap(dir: string): Map<string, string> {
  if (!existsSync(dir)) {
    throw new Error(`Directory not found: ${dir}`);
  }
  const map = new Map<string, string>();
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.ansi')) continue;
    const stem = basename(file, '.ansi');
    const content = readFileSync(join(dir, file), 'utf-8').replace(/\n$/, '');
    map.set(stem, content);
  }
  return map;
}

function lookupStoryMeta(stem: string): Pick<StoryMeta, 'id' | 'group' | 'title'> {
  const match = allStories.find((story) => storySnapshotKey(story.id) === stem);
  if (match) {
    return { id: match.id, group: match.group, title: match.title };
  }
  const parts = stem.split('__');
  const group = parts[0] || 'story';
  const name = parts.slice(1).join('/') || stem;
  return { id: `${group}/${name}`, group, title: name };
}

function compareDirectories(beforeDir: string, afterDir: string, outDir: string): void {
  const beforeMap = readAnsiMap(resolve(beforeDir));
  const afterMap = readAnsiMap(resolve(afterDir));
  const allKeys = [...new Set([...beforeMap.keys(), ...afterMap.keys()])].sort();

  const changed: Array<{
    stem: string;
    status: 'changed' | 'added' | 'removed';
    meta: Pick<StoryMeta, 'id' | 'group' | 'title'>;
    pngPath?: string;
  }> = [];

  const resolvedOut = resolve(outDir);

  for (const stem of allKeys) {
    const before = beforeMap.get(stem);
    const after = afterMap.get(stem);
    if (before === after) continue;

    const meta = lookupStoryMeta(stem);

    if (before === undefined && after !== undefined) {
      mkdirSync(resolvedOut, { recursive: true });
      const beforePlaceholder = `${DIM}(new story — not present before)${RESET}`;
      const svgPath = join(resolvedOut, `${stem}__compare.svg`);
      const pngPath = join(resolvedOut, `${stem}__compare.png`);
      writeFileSync(svgPath, renderComparisonSvg(beforePlaceholder, after, meta), 'utf-8');
      writeFileSync(pngPath, renderComparisonPng(beforePlaceholder, after, meta));
      changed.push({ stem, status: 'added', meta, pngPath });
    } else if (before !== undefined && after === undefined) {
      changed.push({ stem, status: 'removed', meta });
    } else if (before !== undefined && after !== undefined) {
      mkdirSync(resolvedOut, { recursive: true });
      const svgPath = join(resolvedOut, `${stem}__compare.svg`);
      const pngPath = join(resolvedOut, `${stem}__compare.png`);
      writeFileSync(svgPath, renderComparisonSvg(before, after, meta), 'utf-8');
      writeFileSync(pngPath, renderComparisonPng(before, after, meta));
      changed.push({ stem, status: 'changed', meta, pngPath });
    }
  }

  if (changed.length === 0) {
    console.log(`${pc.green('No visual differences detected')} across ${allKeys.length} stories.`);
    return;
  }

  console.log(
    `${pc.green('Generated')} ${BOLD}${changed.filter((c) => c.pngPath).length}${RESET} Before | After comparisons in ${CYAN}${resolvedOut}${RESET}\n`
  );

  console.log(`${BOLD}PR Markdown snippet:${RESET}\n`);
  console.log('### CLI Visual Diff\n');
  for (const item of changed) {
    if (item.status === 'removed') {
      console.log(`- Removed story: \`${item.meta.id}\``);
      continue;
    }
    const label = item.status === 'added' ? `${item.meta.id} (new)` : item.meta.id;
    console.log(`#### \`${label}\``);
    console.log(`<!-- Attach ${item.pngPath} -->`);
    console.log(`![${item.meta.id} before/after](${basename(item.pngPath!)})\n`);
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      story: { type: 'string' },
      all: { type: 'boolean', default: false },
      images: { type: 'boolean', default: false },
      compare: { type: 'boolean', default: false },
      out: { type: 'string' },
      format: { type: 'string', default: 'both' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) {
    showUsage();
    return;
  }

  if (values.compare) {
    const [beforeDir, afterDir] = positionals;
    if (!beforeDir || !afterDir) {
      console.error(
        `${YELLOW}Usage: pnpm storybook:compare <before-dir> <after-dir> [--out <dir>]${RESET}`
      );
      process.exitCode = 1;
      return;
    }
    compareDirectories(beforeDir, afterDir, values.out ?? '.storybook-out/compare');
    return;
  }

  if (values.images) {
    const format = values.format;
    if (format !== 'png' && format !== 'svg' && format !== 'both') {
      console.error(`${YELLOW}Invalid --format "${format}". Expected png, svg, or both.${RESET}`);
      process.exitCode = 1;
      return;
    }
    await exportImages({
      filter: values.story,
      outDir: values.out ?? '.storybook-out',
      format,
    });
    return;
  }

  if (values.story || values.all) {
    await renderLive(values.story);
    return;
  }

  printCatalog();
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
});

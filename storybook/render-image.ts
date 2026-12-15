import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { Resvg } from '@resvg/resvg-js';
import {
  parseAnsiLines,
  stringCellWidth,
  TERMINAL_THEME,
  type AnsiStyle,
  type StyledLine,
} from './ansi.ts';
import type { StoryCapture, StoryMeta } from './types.ts';

const require = createRequire(import.meta.url);

// Exact DejaVu Sans Mono metrics: advanceWidthMax = 1233, unitsPerEm = 2048.
const FONT_FAMILY = 'DejaVu Sans Mono';
const FONT_STACK = "'DejaVu Sans Mono', ui-monospace, SFMono-Regular, Menlo, monospace";
const FONT_SIZE = 14;
const CHAR_WIDTH = FONT_SIZE * (1233 / 2048);
const LINE_HEIGHT = 20;
const BASELINE_OFFSET = 15;
const TITLEBAR_HEIGHT = 38;
const CARD_PADDING_X = 20;
const CARD_PADDING_Y = 16;
const CARD_RADIUS = 12;
const MIN_COLUMNS = 56;

let cachedFontFiles: string[] | undefined;

export function getBundledFontFiles(): string[] {
  if (cachedFontFiles) return cachedFontFiles;
  const pkgPath = require.resolve('dejavu-fonts-ttf/package.json');
  const ttfDir = join(dirname(pkgPath), 'ttf');
  const candidates = [
    'DejaVuSansMono.ttf',
    'DejaVuSansMono-Bold.ttf',
    'DejaVuSansMono-Oblique.ttf',
    'DejaVuSansMono-BoldOblique.ttf',
  ].map((file) => join(ttfDir, file));

  const existing = candidates.filter((file) => existsSync(file));
  if (existing.length < 2) {
    throw new Error(`Bundled DejaVu Sans Mono .ttf files not found in ${ttfDir}`);
  }
  cachedFontFiles = existing;
  return existing;
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export interface TerminalCardOptions {
  title: string;
  badge?: {
    text: string;
    bg: string;
    fg: string;
    border: string;
  };
  minColumns?: number;
  minRows?: number;
}

interface CardGeometry {
  width: number;
  height: number;
  bodyHeight: number;
  lines: StyledLine[];
}

function measureCard(ansi: string, options: TerminalCardOptions): CardGeometry {
  const lines = parseAnsiLines(ansi);
  const maxLineCols = lines.reduce((max, line) => Math.max(max, line.columns), 0);
  const badgeCols = options.badge ? stringCellWidth(options.badge.text) + 6 : 0;
  const titleCols = stringCellWidth(options.title) + 14 + badgeCols;
  const columns = Math.max(options.minColumns ?? MIN_COLUMNS, maxLineCols, titleCols);
  const rowCount = Math.max(options.minRows ?? 1, lines.length);

  const width = Math.ceil(CARD_PADDING_X * 2 + columns * CHAR_WIDTH);
  const bodyHeight = Math.ceil(CARD_PADDING_Y * 2 + rowCount * LINE_HEIGHT);
  const height = TITLEBAR_HEIGHT + bodyHeight;
  return { width, height, bodyHeight, lines };
}

function resolveColors(style: AnsiStyle): { fg: string; bg?: string } {
  const rawFg = style.fg ?? TERMINAL_THEME.foreground;
  const rawBg = style.bg;
  if (style.inverse) {
    return {
      fg: rawBg ?? TERMINAL_THEME.background,
      bg: rawFg,
    };
  }
  return { fg: rawFg, bg: rawBg };
}

function renderCardGroup(
  ansi: string,
  options: TerminalCardOptions,
  offsetX = 0,
  offsetY = 0,
  forcedHeight?: number
): { svg: string; width: number; height: number } {
  const geo = measureCard(ansi, options);
  const height = forcedHeight ?? geo.height;
  const parts: string[] = [];

  parts.push(`<g transform="translate(${offsetX}, ${offsetY})">`);

  // Outer terminal card background + border
  parts.push(
    `  <rect x="0.5" y="0.5" width="${geo.width - 1}" height="${height - 1}" rx="${CARD_RADIUS}" fill="${TERMINAL_THEME.background}" stroke="${TERMINAL_THEME.border}" stroke-width="1"/>`
  );

  // Titlebar background (rounded top corners via clip path)
  const clipId = `tb-${offsetX}-${offsetY}`;
  parts.push(
    `  <defs><clipPath id="${clipId}"><rect x="1" y="1" width="${geo.width - 2}" height="${TITLEBAR_HEIGHT}" rx="${CARD_RADIUS - 1}"/></clipPath></defs>`
  );
  parts.push(
    `  <rect x="1" y="1" width="${geo.width - 2}" height="${TITLEBAR_HEIGHT}" fill="${TERMINAL_THEME.titlebar}" clip-path="url(#${clipId})"/>`
  );
  parts.push(
    `  <rect x="1" y="${TITLEBAR_HEIGHT - 10}" width="${geo.width - 2}" height="11" fill="${TERMINAL_THEME.titlebar}"/>`
  );
  parts.push(
    `  <line x1="1" y1="${TITLEBAR_HEIGHT}" x2="${geo.width - 1}" y2="${TITLEBAR_HEIGHT}" stroke="${TERMINAL_THEME.border}" stroke-width="1"/>`
  );

  // macOS traffic-light window controls
  const dotY = TITLEBAR_HEIGHT / 2;
  parts.push(`  <circle cx="20" cy="${dotY}" r="5.5" fill="#ff5f56"/>`);
  parts.push(`  <circle cx="38" cy="${dotY}" r="5.5" fill="#ffbd2e"/>`);
  parts.push(`  <circle cx="56" cy="${dotY}" r="5.5" fill="#27c93f"/>`);

  // Title text
  parts.push(
    `  <text x="76" y="${dotY + 4.5}" font-family="${FONT_STACK}" font-size="12.5" fill="${TERMINAL_THEME.muted}">${escapeXml(options.title)}</text>`
  );

  // Optional right-aligned badge (e.g. Before / After)
  if (options.badge) {
    const badgeW = Math.ceil(stringCellWidth(options.badge.text) * 7.6 + 18);
    const badgeH = 22;
    const badgeX = geo.width - badgeW - 14;
    const badgeY = (TITLEBAR_HEIGHT - badgeH) / 2;
    parts.push(
      `  <rect x="${badgeX}" y="${badgeY}" width="${badgeW}" height="${badgeH}" rx="6" fill="${options.badge.bg}" stroke="${options.badge.border}" stroke-width="1"/>`
    );
    parts.push(
      `  <text x="${badgeX + badgeW / 2}" y="${badgeY + 15}" text-anchor="middle" font-family="${FONT_STACK}" font-size="11.5" font-weight="bold" fill="${options.badge.fg}">${escapeXml(options.badge.text)}</text>`
    );
  }

  // Terminal lines
  for (let rowIndex = 0; rowIndex < geo.lines.length; rowIndex++) {
    const line = geo.lines[rowIndex]!;
    const rowTop = TITLEBAR_HEIGHT + CARD_PADDING_Y + rowIndex * LINE_HEIGHT;
    const textY = rowTop + BASELINE_OFFSET;
    let colCursor = 0;

    for (const span of line.spans) {
      const spanX = CARD_PADDING_X + colCursor * CHAR_WIDTH;
      const spanW = span.columns * CHAR_WIDTH;
      const { fg, bg } = resolveColors(span.style);

      if (bg) {
        parts.push(
          `  <rect x="${spanX.toFixed(2)}" y="${rowTop.toFixed(2)}" width="${Math.max(spanW, CHAR_WIDTH * 0.5).toFixed(2)}" height="${LINE_HEIGHT}" fill="${bg}"/>`
        );
      }

      if (span.text.trim().length > 0 || span.style.underline || span.style.strikethrough) {
        const attrs: string[] = [
          `x="${spanX.toFixed(2)}"`,
          `y="${textY.toFixed(2)}"`,
          `font-family="${FONT_STACK}"`,
          `font-size="${FONT_SIZE}"`,
          `fill="${fg}"`,
          `xml:space="preserve"`,
        ];
        if (span.style.bold) attrs.push('font-weight="bold"');
        if (span.style.italic) attrs.push('font-style="italic"');
        if (span.style.dim) attrs.push('opacity="0.62"');

        if (span.text.trim().length > 0) {
          parts.push(`  <text ${attrs.join(' ')}>${escapeXml(span.text)}</text>`);
        }

        const lineOpacity = span.style.dim ? ' opacity="0.62"' : '';
        if (span.style.underline) {
          const uy = (textY + 2.5).toFixed(2);
          parts.push(
            `  <line x1="${spanX.toFixed(2)}" y1="${uy}" x2="${(spanX + spanW).toFixed(2)}" y2="${uy}" stroke="${fg}" stroke-width="1"${lineOpacity}/>`
          );
        }
        if (span.style.strikethrough) {
          const sy = (rowTop + LINE_HEIGHT * 0.55).toFixed(2);
          parts.push(
            `  <line x1="${spanX.toFixed(2)}" y1="${sy}" x2="${(spanX + spanW).toFixed(2)}" y2="${sy}" stroke="${fg}" stroke-width="1"${lineOpacity}/>`
          );
        }
      }

      colCursor += span.columns;
    }
  }

  parts.push('</g>');
  return { svg: parts.join('\n'), width: geo.width, height };
}

function renderSvgToPng(svg: string, scale = 2): Buffer {
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'zoom', value: scale },
    font: {
      fontFiles: getBundledFontFiles(),
      loadSystemFonts: false,
      defaultFontFamily: FONT_FAMILY,
      monospaceFamily: FONT_FAMILY,
    },
  });
  return Buffer.from(resvg.render().asPng());
}

/**
 * Render a captured story frame as a crisp macOS-style dark terminal card SVG.
 */
export function renderTerminalSvg(
  capture: Pick<StoryCapture, 'ansi' | 'meta'>,
  options: { padding?: number; badge?: TerminalCardOptions['badge'] } = {}
): string {
  const outerPad = options.padding ?? 16;
  const headerTitle = `${capture.meta.group} / ${capture.meta.title}`;
  const card = renderCardGroup(
    capture.ansi,
    { title: headerTitle, badge: options.badge },
    outerPad,
    outerPad
  );

  const totalWidth = card.width + outerPad * 2;
  const totalHeight = card.height + outerPad * 2;

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="${totalHeight}" viewBox="0 0 ${totalWidth} ${totalHeight}">`,
    `  <rect width="${totalWidth}" height="${totalHeight}" fill="#010409" rx="16"/>`,
    card.svg,
    '</svg>',
  ].join('\n');
}

/**
 * Render a captured story frame as a 2x retina PNG using `@resvg/resvg-js` and
 * bundled DejaVu Sans Mono `.ttf` fonts (`loadSystemFonts: false` for deterministic CI).
 */
export function renderTerminalPng(
  capture: Pick<StoryCapture, 'ansi' | 'meta'>,
  options: { padding?: number; scale?: number; badge?: TerminalCardOptions['badge'] } = {}
): Buffer {
  const svg = renderTerminalSvg(capture, options);
  return renderSvgToPng(svg, options.scale ?? 2);
}

/**
 * Render a side-by-side Before | After comparison SVG for PR descriptions.
 */
export function renderComparisonSvg(
  beforeAnsi: string,
  afterAnsi: string,
  meta: Pick<StoryMeta, 'id' | 'group' | 'title'>
): string {
  const outerPad = 20;
  const headerHeight = 46;
  const gap = 20;

  const beforeLabel = `${meta.group} / ${meta.title}`;
  const beforeBadge = { text: 'BEFORE', bg: '#3d1d20', fg: '#ff7b72', border: '#6e3630' };
  const afterBadge = { text: 'AFTER', bg: '#163322', fg: '#56d364', border: '#238636' };

  const beforeGeo = measureCard(beforeAnsi, { title: beforeLabel, badge: beforeBadge });
  const afterGeo = measureCard(afterAnsi, { title: beforeLabel, badge: afterBadge });
  const unifiedHeight = Math.max(beforeGeo.height, afterGeo.height);

  const beforeCard = renderCardGroup(
    beforeAnsi,
    { title: beforeLabel, badge: beforeBadge },
    outerPad,
    outerPad + headerHeight,
    unifiedHeight
  );
  const afterCard = renderCardGroup(
    afterAnsi,
    { title: beforeLabel, badge: afterBadge },
    outerPad + beforeCard.width + gap,
    outerPad + headerHeight,
    unifiedHeight
  );

  const totalWidth = outerPad * 2 + beforeCard.width + gap + afterCard.width;
  const totalHeight = outerPad * 2 + headerHeight + unifiedHeight;

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="${totalHeight}" viewBox="0 0 ${totalWidth} ${totalHeight}">`,
    `  <rect width="${totalWidth}" height="${totalHeight}" fill="#010409" rx="16"/>`,
    `  <text x="${outerPad + 4}" y="${outerPad + 24}" font-family="${FONT_STACK}" font-size="16" font-weight="bold" fill="${TERMINAL_THEME.foreground}">${escapeXml(meta.id)}</text>`,
    `  <text x="${outerPad + 4}" y="${outerPad + 40}" font-family="${FONT_STACK}" font-size="12" fill="${TERMINAL_THEME.muted}">${escapeXml(`${meta.group} / ${meta.title}`)}</text>`,
    beforeCard.svg,
    afterCard.svg,
    '</svg>',
  ].join('\n');
}

/**
 * Render a side-by-side Before | After comparison PNG at 2x retina scale.
 */
export function renderComparisonPng(
  beforeAnsi: string,
  afterAnsi: string,
  meta: Pick<StoryMeta, 'id' | 'group' | 'title'>,
  options: { scale?: number } = {}
): Buffer {
  const svg = renderComparisonSvg(beforeAnsi, afterAnsi, meta);
  return renderSvgToPng(svg, options.scale ?? 2);
}

export interface GalleryEntry {
  id: string;
  group: string;
  title: string;
  description: string;
  snapshotKey: string;
  pngFile?: string;
  svgFile?: string;
}

/**
 * Generate a self-contained dark visual gallery `index.html` for inspecting all rendered stories.
 */
export function renderGalleryHtml(entries: readonly GalleryEntry[]): string {
  const groups = new Map<string, GalleryEntry[]>();
  for (const entry of entries) {
    const list = groups.get(entry.group) ?? [];
    list.push(entry);
    groups.set(entry.group, list);
  }

  const sectionsHtml = [...groups.entries()]
    .map(([group, groupEntries]) => {
      const cards = groupEntries
        .map((entry) => {
          const imgSrc = entry.pngFile ?? entry.svgFile ?? '';
          const links = [
            entry.pngFile ? `<a href="${escapeXml(entry.pngFile)}">PNG</a>` : '',
            entry.svgFile ? `<a href="${escapeXml(entry.svgFile)}">SVG</a>` : '',
            `<a href="${escapeXml(`${entry.snapshotKey}.txt`)}">TXT</a>`,
          ]
            .filter(Boolean)
            .join(' · ');

          return `
      <article class="card">
        <header class="card-header">
          <div>
            <h3>${escapeXml(entry.title)}</h3>
            <p class="story-id">${escapeXml(entry.id)}</p>
          </div>
          <div class="links">${links}</div>
        </header>
        <p class="desc">${escapeXml(entry.description)}</p>
        ${imgSrc ? `<a class="preview" href="${escapeXml(imgSrc)}" target="_blank" rel="noreferrer"><img src="${escapeXml(imgSrc)}" alt="${escapeXml(entry.id)}" loading="lazy"/></a>` : ''}
      </article>`;
        })
        .join('\n');

      return `
    <section class="group">
      <h2>${escapeXml(group)} <span>(${groupEntries.length})</span></h2>
      <div class="grid">${cards}
      </div>
    </section>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>skills CLI Storybook</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #010409;
      --surface: #0d1117;
      --border: #30363d;
      --text: #e6edf3;
      --muted: #8b949e;
      --accent: #58a6ff;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 32px;
      background: var(--bg);
      color: var(--text);
      font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
    }
    header.top {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      border-bottom: 1px solid var(--border);
      padding-bottom: 16px;
      margin-bottom: 32px;
    }
    header.top h1 { margin: 0; font-size: 24px; }
    header.top p { margin: 0; color: var(--muted); font-size: 14px; }
    section.group { margin-bottom: 40px; }
    section.group h2 {
      margin: 0 0 16px;
      font-size: 16px;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--muted);
    }
    section.group h2 span { font-weight: 400; }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(520px, 1fr));
      gap: 20px;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .card-header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 12px;
    }
    .card h3 { margin: 0; font-size: 15px; }
    .story-id {
      margin: 2px 0 0;
      font-family: ${FONT_STACK};
      font-size: 12px;
      color: var(--accent);
    }
    .desc { margin: 0; font-size: 13px; color: var(--muted); }
    .links { font-size: 12px; white-space: nowrap; }
    .links a { color: var(--accent); text-decoration: none; }
    .links a:hover { text-decoration: underline; }
    .preview { display: block; border-radius: 10px; overflow: hidden; }
    .preview img { width: 100%; height: auto; display: block; }
  </style>
</head>
<body>
  <header class="top">
    <h1>skills CLI Storybook</h1>
    <p>${entries.length} stories</p>
  </header>
  ${sectionsHtml}
</body>
</html>
`;
}

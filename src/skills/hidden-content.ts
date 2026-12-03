import { diagnostics, warn } from '../diagnostics.ts';
import type { HashedFile } from './hash.ts';

/**
 * Text in a skill that a person reviewing it cannot see but an agent still
 * reads (#599): comments vanish when Markdown is rendered, and invisible
 * Unicode is never drawn.
 */
export interface HiddenContent {
  /** File path relative to the skill folder, `/`-separated. */
  path: string;
  /** 1-based line where the hidden text starts. */
  line: number;
  kind: HiddenContentKind;
  /** The hidden text made readable: the comment, the decoded text, or the code points. */
  text: string;
}

export type HiddenContentKind =
  | 'html-comment'
  | 'markdown-comment'
  | 'unicode-tags'
  | 'variation-selectors'
  | 'bidi-controls'
  | 'invisible-characters';

/** Maximum hidden-content findings collected across a skill's files. */
export const MAX_HIDDEN_CONTENT_FINDINGS = 100;

/** Maximum bytes/characters scanned per file (2 MiB). */
const MAX_SCAN_FILE_BYTES = 2 * 1024 * 1024;

/** Maximum bytes/characters scanned across all files of a skill (10 MiB). */
const MAX_SCAN_TOTAL_BYTES = 10 * 1024 * 1024;

/** Maximum UTF-16 code units kept per finding's decoded text. */
const MAX_HIDDEN_TEXT_LENGTH = 1000;

const MARKDOWN_FILE = /\.(?:md|mdx|markdown)$/i;

// An unclosed comment hides the rest of the file.
const HTML_COMMENT = /<!--([\s\S]*?)(?:-->|$)/dg;

// `[//]: # (text)`: a link reference definition that nothing links to, the
// usual way to write a comment in Markdown.
const MARKDOWN_COMMENT =
  /^ {0,3}\[[^\]\n]+\]:[ \t]*(?:<>|#)[ \t]+(?:"([^"\n]*)"|'([^'\n]*)'|\(([^)\n]*)\))[ \t]*$/dgm;

// Tag characters spell ASCII that is never drawn. Emoji flags such as
// England's are U+1F3F4, a few tag letters or digits, then the cancel tag.
const TAGS = /(\u{1F3F4}?)([\u{E0000}-\u{E007F}]+)/gu;
const FLAG_TAGS = /^[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{2,7}\u{E007F}$/u;

// One selector after a character picks its glyph, as U+FE0F makes U+2764 a red
// heart, and a CJK ideograph takes one from U+E0100 up. A run carries one byte each.
const SELECTORS = /[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]{2,}/gu;
const SUPPLEMENTAL_SELECTOR = /[\u{E0100}-\u{E01EF}]/u;

// Embeddings, overrides and isolates reorder what is displayed (Trojan Source).
const BIDI = /[\u202A-\u202E\u2066-\u2069]+/g;

// One character that takes no space cannot hide a message, and a lone ZWNJ or
// ZWJ is part of Arabic, Persian and Indic words and of emoji. A run can.
const INVISIBLE = /[\u200B-\u200D\u2060-\u2064\uFEFF\u180E\u3164\uFFA0]{2,}/g;

// Any of the characters above, plus LRM and RLM, inside text that is shown.
const UNDRAWN =
  /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF\u180E\u3164\uFFA0\uFE00-\uFE0F\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;

/**
 * Find text in `files` that is hidden from a reader. Binary files are skipped,
 * and comments are only looked for in Markdown files, outside code.
 */
export function findHiddenContent(files: HashedFile[]): HiddenContent[] {
  const orderedFiles = [...files].sort((a, b) => {
    if (a.path === 'SKILL.md' && b.path !== 'SKILL.md') return -1;
    if (b.path === 'SKILL.md' && a.path !== 'SKILL.md') return 1;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });

  const found: Array<HiddenContent & { index: number }> = [];
  let scannedBytes = 0;

  for (const { path, content } of orderedFiles) {
    const remaining = MAX_HIDDEN_CONTENT_FINDINGS - found.length;
    if (remaining <= 0) break;

    const fileBudget = Math.min(MAX_SCAN_FILE_BYTES, MAX_SCAN_TOTAL_BYTES - scannedBytes);
    if (fileBudget <= 0) break;

    let text: string;
    if (typeof content === 'string') {
      text = content.length > fileBudget ? content.slice(0, fileBudget) : content;
      scannedBytes += text.length;
    } else {
      if (content.includes(0)) continue;
      const slice = content.length > fileBudget ? content.subarray(0, fileBudget) : content;
      text = slice.toString('utf8');
      scannedBytes += slice.length;
    }

    let newlineOffsets: number[] | undefined;
    const fileFound: Array<HiddenContent & { index: number }> = [];
    const add = (kind: HiddenContentKind, index: number, hidden: string) => {
      newlineOffsets ??= buildNewlineOffsets(text);
      fileFound.push({
        path,
        line: lineNumberAt(newlineOffsets, index),
        kind,
        text: capText(hidden, MAX_HIDDEN_TEXT_LENGTH).replace(UNDRAWN, (c) => `<${codePoint(c)}>`),
        index,
      });
    };

    if (MARKDOWN_FILE.test(path)) {
      // Blank out code, keeping offsets, so matches index into `text`.
      const prose = blankMarkdownCode(text);
      let htmlMatches = 0;
      for (const match of prose.matchAll(HTML_COMMENT)) {
        const [start, end] = match.indices![1]!;
        if (start === end) continue;
        const comment = text.slice(start, end).trim();
        if (comment) {
          add('html-comment', match.index, comment);
          if (++htmlMatches >= remaining) break;
        }
      }
      let mdMatches = 0;
      for (const match of prose.matchAll(MARKDOWN_COMMENT)) {
        const title = match.indices!.slice(1).find(Boolean)!;
        add('markdown-comment', match.index, text.slice(...title));
        if (++mdMatches >= remaining) break;
      }
    }

    let tagMatches = 0;
    for (const match of text.matchAll(TAGS)) {
      const run = match[2]!;
      if (match[1] && FLAG_TAGS.test(run)) continue;
      let ascii = '';
      let truncated = false;
      for (const c of run) {
        const code = c.codePointAt(0)! - 0xe0000;
        if (code >= 0x20 && code < 0x7f) {
          if (ascii.length >= MAX_HIDDEN_TEXT_LENGTH) {
            truncated = true;
            break;
          }
          ascii += String.fromCharCode(code);
        }
      }
      const decoded = ascii ? (truncated ? `${ascii}…` : ascii) : codePoints(run);
      add('unicode-tags', match.index + match[1]!.length, decoded);
      if (++tagMatches >= remaining) break;
    }

    let selectorMatches = 0;
    for (const match of text.matchAll(SELECTORS)) {
      const run = match[0];
      if (!SUPPLEMENTAL_SELECTOR.test(run)) continue;
      const bytes: number[] = [];
      let truncated = false;
      const maxBytes = MAX_HIDDEN_TEXT_LENGTH * 4;
      for (const c of run) {
        if (bytes.length >= maxBytes) {
          truncated = true;
          break;
        }
        const code = c.codePointAt(0)!;
        bytes.push(code <= 0xfe0f ? code - 0xfe00 : code - 0xe0100 + 16);
      }
      const decoded = Buffer.from(bytes).toString('utf8');
      const value = truncated && decoded.length <= MAX_HIDDEN_TEXT_LENGTH ? `${decoded}…` : decoded;
      add('variation-selectors', match.index, value);
      if (++selectorMatches >= remaining) break;
    }

    // Scan bidi controls directly in O(n) and group matches per line.
    const bidi = new RegExp(BIDI.source, 'g');
    let bidiMatches = 0;
    let bidiMatch: RegExpExecArray | null;
    while ((bidiMatch = bidi.exec(text)) !== null) {
      const start = bidiMatch.index;
      const nl = text.indexOf('\n', start);
      const lineEnd = nl === -1 ? text.length : nl;
      let controls = bidiMatch[0];
      let eof = false;
      let next: RegExpExecArray | null;
      while ((next = bidi.exec(text)) !== null) {
        if (next.index >= lineEnd) {
          bidi.lastIndex = next.index;
          break;
        }
        controls += next[0];
      }
      if (next === null) eof = true;
      add('bidi-controls', start, codePoints(controls));
      if (++bidiMatches >= remaining || eof || nl === -1) break;
    }

    let invisibleMatches = 0;
    for (const match of text.matchAll(INVISIBLE)) {
      add('invisible-characters', match.index, codePoints(match[0]));
      if (++invisibleMatches >= remaining) break;
    }

    if (fileFound.length > remaining) {
      fileFound.sort((a, b) => a.index - b.index);
      found.push(...fileFound.slice(0, remaining));
    } else {
      found.push(...fileFound);
    }
  }

  return found
    .sort((a, b) => (a.path === b.path ? a.index - b.index : a.path < b.path ? -1 : 1))
    .map(({ index: _, ...hidden }) => hidden);
}

function buildNewlineOffsets(text: string): number[] {
  const offsets: number[] = [];
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) {
    offsets.push(i);
  }
  return offsets;
}

/** 1-based line number for `index`, using precomputed `\n` offsets in O(log n). */
function lineNumberAt(newlineOffsets: number[], index: number): number {
  let low = 0;
  let high = newlineOffsets.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (newlineOffsets[mid]! < index) low = mid + 1;
    else high = mid;
  }
  return low + 1;
}

function capText(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text;
  const code = text.charCodeAt(maxUnits - 1);
  const end = code >= 0xd800 && code <= 0xdbff ? maxUnits - 1 : maxUnits;
  return `${text.slice(0, end)}…`;
}

/**
 * Blank out Markdown fenced code blocks and inline code spans in linear time,
 * preserving exact offsets and newline positions so matches index into `text`.
 */
function blankMarkdownCode(text: string): string {
  if (!text.includes('`') && !text.includes('~')) return text;

  const out: string[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let lineStart = 0;

  while (lineStart <= text.length) {
    const nl = text.indexOf('\n', lineStart);
    const lineEnd = nl === -1 ? text.length : nl;
    const line = text.slice(lineStart, lineEnd);

    if (fenceChar !== null) {
      out.push(' '.repeat(line.length));
      const fence = parseFence(line);
      if (fence && fence.char === fenceChar && fence.len >= fenceLen && fence.isClosing) {
        fenceChar = null;
        fenceLen = 0;
      }
    } else {
      const fence = parseFence(line);
      if (fence && !(fence.char === '`' && fence.hasBacktickInInfo) && nl !== -1) {
        fenceChar = fence.char;
        fenceLen = fence.len;
        out.push(' '.repeat(line.length));
      } else {
        out.push(blankInlineCode(line));
      }
    }

    if (nl === -1) break;
    lineStart = nl + 1;
  }

  return out.join('\n');
}

function parseFence(
  line: string
): { char: '`' | '~'; len: number; hasBacktickInInfo: boolean; isClosing: boolean } | null {
  let i = 0;
  while (i < 3 && i < line.length && line[i] === ' ') i++;
  const ch = line[i];
  if (ch !== '`' && ch !== '~') return null;
  const start = i;
  while (i < line.length && line[i] === ch) i++;
  const len = i - start;
  if (len < 3) return null;
  let isClosing = true;
  let hasBacktickInInfo = false;
  for (; i < line.length; i++) {
    const c = line[i]!;
    if (c === '`') hasBacktickInInfo = true;
    if (c !== ' ' && c !== '\t' && c !== '\r') isClosing = false;
  }
  return { char: ch, len, hasBacktickInInfo, isClosing };
}

function blankInlineCode(line: string): string {
  if (!line.includes('`')) return line;

  const runs: Array<{ start: number; len: number }> = [];
  const byLen = new Map<number, number[]>();
  for (let i = 0; i < line.length;) {
    if (line[i] !== '`') {
      i++;
      continue;
    }
    const start = i;
    while (i < line.length && line[i] === '`') i++;
    const len = i - start;
    const runIndex = runs.length;
    runs.push({ start, len });
    const list = byLen.get(len);
    if (list) list.push(runIndex);
    else byLen.set(len, [runIndex]);
  }

  const cursor = new Map<number, number>();
  let out = '';
  let pos = 0;
  for (let i = 0; i < runs.length;) {
    const open = runs[i]!;
    const indices = byLen.get(open.len)!;
    let c = cursor.get(open.len) ?? 0;
    while (c < indices.length && indices[c]! <= i) c++;
    cursor.set(open.len, c);
    if (c < indices.length) {
      const closeIndex = indices[c]!;
      const close = runs[closeIndex]!;
      const end = close.start + close.len;
      out += line.slice(pos, open.start);
      out += ' '.repeat(end - open.start);
      pos = end;
      i = closeIndex + 1;
    } else {
      i++;
    }
  }
  if (pos === 0) return line;
  return out + line.slice(pos);
}

function codePoint(char: string): string {
  return `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
}

/** `U+200B U+200C (24 characters)` for a run of characters that are not drawn. */
function codePoints(run: string): string {
  const unique = new Set<string>();
  let count = 0;
  for (const c of run) {
    unique.add(c);
    count++;
  }
  const list = [...unique].map(codePoint).join(' ');
  return list + (count > 1 ? ` (${count} characters)` : '');
}

/** Warn when the files of `skill` hide text from a reader. */
export function warnHiddenContent(skill: string, files: HashedFile[]): void {
  const found = findHiddenContent(files);
  if (found.length > 0) warn(diagnostics.SKILLS_HIDDEN_CONTENT({ skill, found }));
}
